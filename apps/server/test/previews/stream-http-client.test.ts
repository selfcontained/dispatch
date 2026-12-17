import { duplexPair, Readable, type Duplex } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import {
  StreamHttpClient,
  StreamHttpError,
  type ConnectStream,
  type StreamHttpClientOptions,
} from "../../src/previews/stream-http-client.js";

interface UpstreamConn {
  index: number;
  client: Duplex;
  server: Duplex;
  received: string;
}

/**
 * In-memory tunnel: every connectStream call yields one side of a duplex
 * pair. `respond` sees each request head (and buffered bytes) and writes raw
 * response bytes, so tests control framing exactly.
 */
function harness(
  respond: (head: string, conn: UpstreamConn) => void,
  options: Partial<StreamHttpClientOptions> = {}
) {
  const conns: UpstreamConn[] = [];
  let refuse = false;
  const connect: ConnectStream = async (signal) => {
    signal?.throwIfAborted();
    if (refuse) throw new Error("forbidden");
    const [client, server] = duplexPair();
    const conn: UpstreamConn = {
      index: conns.length,
      client,
      server,
      received: "",
    };
    conns.push(conn);
    let pending = "";
    server.on("data", (chunk: Buffer) => {
      conn.received += chunk.toString("latin1");
      pending += chunk.toString("latin1");
      let end: number;
      while ((end = pending.indexOf("\r\n\r\n")) >= 0) {
        const head = pending.slice(0, end);
        pending = pending.slice(end + 4);
        if (/[A-Z]+ \/\S* HTTP\/1\.1/.test(head)) respond(head, conn);
      }
    });
    server.on("error", () => {});
    return { stream: client, lease: { pid: 42, startTime: "boot" } };
  };
  const client = new StreamHttpClient({ connectStream: connect, ...options });
  return {
    client,
    conns,
    refuse: () => {
      refuse = true;
    },
  };
}

const get = (path: string, extra: Array<[string, string]> = []) => ({
  method: "GET",
  target: path,
  headers: [["Host", "127.0.0.1:5173"], ...extra] as Array<[string, string]>,
});

const ok = (body: string, extra = "") =>
  `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\n${extra}\r\n${body}`;

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

let active: StreamHttpClient | null = null;
afterEach(() => active?.close());

function setup(...args: Parameters<typeof harness>) {
  const h = harness(...args);
  active = h.client;
  return h;
}

describe("keep-alive pooling", () => {
  it("reuses one stream for sequential Content-Length and chunked responses", async () => {
    let n = 0;
    const { client, conns } = setup((_head, conn) => {
      n++;
      conn.server.write(
        n === 1
          ? ok("first")
          : "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;ext=1\r\nsec\r\n3\r\nond\r\n0\r\nX-Trailer: t\r\n\r\n"
      );
    });
    const one = await client.request(get("/a"));
    expect(one.status).toBe(200);
    expect(one.bodyLength).toBe(5);
    expect(await text(one.body)).toBe("first");
    await tick();
    const two = await client.request(get("/b"));
    expect(two.bodyLength).toBeNull();
    expect(await text(two.body)).toBe("second");
    await tick();
    expect(conns).toHaveLength(1);
    expect(client.stats()).toMatchObject({ connects: 1, reuses: 1, idle: 1 });
    expect(conns[0].received).toContain(
      "GET /a HTTP/1.1\r\nHost: 127.0.0.1:5173\r\n\r\n"
    );
  });

  it("never sends caller Connection/TE/CL/Upgrade headers", async () => {
    const { client, conns } = setup((_h, c) => c.server.write(ok("x")));
    const res = await client.request(
      get("/", [
        ["Connection", "close"],
        ["Keep-Alive", "1"],
        ["Content-Length", "99"],
      ])
    );
    await text(res.body);
    expect(conns[0].received).not.toMatch(/content-length|keep-alive/i);
  });

  it.each([
    ["Connection: close", ok("x", "Connection: close\r\n")],
    ["HTTP/1.0", "HTTP/1.0 200 OK\r\nContent-Length: 1\r\n\r\nx"],
    ["close-delimited", "HTTP/1.1 200 OK\r\n\r\nxyz"],
  ])("discards the stream after %s", async (_label, response) => {
    const { client, conns } = setup((_h, c) => {
      c.server.write(response);
      if (!/Content-Length/.test(response)) c.server.end();
    });
    const res = await client.request(get("/"));
    await text(res.body);
    await tick();
    expect(conns[0].client.destroyed).toBe(true);
    expect(client.stats().idle).toBe(0);
    const again = await client.request(get("/"));
    await text(again.body);
    expect(conns).toHaveLength(2);
  });

  it("discards a stream with stray bytes after the response", async () => {
    const { client, conns } = setup((_h, c) =>
      c.server.write(ok("x") + "HTTP/1.1 200 OK\r\n")
    );
    await text((await client.request(get("/"))).body);
    await tick();
    expect(conns[0].client.destroyed).toBe(true);
  });

  it("discards an idle stream the upstream writes to or closes", async () => {
    const { client, conns } = setup((_h, c) => c.server.write(ok("x")));
    await text((await client.request(get("/"))).body);
    await tick();
    expect(client.stats().idle).toBe(1);
    conns[0].server.write("garbage");
    await tick();
    expect(client.stats().idle).toBe(0);
    expect(conns[0].client.destroyed).toBe(true);
  });

  it("reclaims idle streams after the idle timeout", async () => {
    const { client, conns } = setup((_h, c) => c.server.write(ok("x")), {
      idleTimeoutMs: 30,
    });
    await text((await client.request(get("/"))).body);
    await tick();
    expect(client.stats().idle).toBe(1);
    await tick(60);
    expect(client.stats().idle).toBe(0);
    expect(conns[0].client.destroyed).toBe(true);
  });

  it("caps busy streams and hands a freed stream to the queue", async () => {
    const parked: UpstreamConn[] = [];
    const { client, conns } = setup((_h, c) => parked.push(c), {
      maxHttpStreams: 2,
    });
    const a = client.request(get("/1"));
    const b = client.request(get("/2"));
    const c = client.request(get("/3"));
    await tick();
    expect(conns).toHaveLength(2);
    expect(client.stats().waiting).toBe(1);
    parked[0].server.write(ok("one"));
    expect(await text((await a).body)).toBe("one");
    await tick();
    expect(parked).toHaveLength(3);
    expect(parked[2]).toBe(parked[0]);
    parked[1].server.write(ok("two"));
    parked[2].server.write(ok("three"));
    expect(await text((await b).body)).toBe("two");
    expect(await text((await c).body)).toBe("three");
    expect(conns).toHaveLength(2);
  });

  it("answers 503 when the queue wait expires", async () => {
    const { client } = setup(() => {}, {
      maxHttpStreams: 1,
      queueTimeoutMs: 30,
    });
    void client.request(get("/hang")).catch(() => {});
    await tick();
    await expect(client.request(get("/x"))).rejects.toMatchObject({
      status: 503,
      code: "http_quota",
    });
  });
});

describe("strict framing", () => {
  it.each([
    [
      "TE + CL",
      "HTTP/1.1 200 OK\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n",
    ],
    [
      "conflicting CL",
      "HTTP/1.1 200 OK\r\nContent-Length: 3\r\nContent-Length: 4\r\n\r\n",
    ],
    ["CL list", "HTTP/1.1 200 OK\r\nContent-Length: 3, 4\r\n\r\n"],
    ["bad CL", "HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n"],
    ["gzip TE", "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n"],
    [
      "obs-fold",
      "HTTP/1.1 200 OK\r\nX-A: 1\r\n  folded\r\nContent-Length: 0\r\n\r\n",
    ],
    ["space before colon", "HTTP/1.1 200 OK\r\nContent-Length : 0\r\n\r\n"],
    ["bad status line", "HTTP/2 200 OK\r\nContent-Length: 0\r\n\r\n"],
    [
      "unexpected 101",
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n",
    ],
  ])(
    "rejects %s with 502 and discards the stream",
    async (_label, response) => {
      const { client, conns } = setup((_h, c) => c.server.write(response));
      await expect(client.request(get("/"))).rejects.toMatchObject({
        status: 502,
      });
      await tick();
      expect(conns[0].client.destroyed).toBe(true);
      expect(client.stats()).toMatchObject({ http: 0, idle: 0 });
    }
  );

  it("accepts identical duplicate Content-Length values", async () => {
    const { client } = setup((_h, c) =>
      c.server.write(
        "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\nok"
      )
    );
    expect(await text((await client.request(get("/"))).body)).toBe("ok");
  });

  it.each([
    ["non-hex size", "zz\r\nabc\r\n0\r\n\r\n"],
    ["missing CRLF after data", "3\r\nabcX\r\n0\r\n\r\n"],
    ["bare LF", "3\nabc\r\n0\r\n\r\n"],
  ])(
    "fails the body on invalid chunking (%s) and discards",
    async (_l, chunks) => {
      const { client, conns } = setup((_h, c) =>
        c.server.write(
          `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${chunks}`
        )
      );
      const res = await client.request(get("/"));
      await expect(text(res.body)).rejects.toThrow();
      await tick();
      expect(conns[0].client.destroyed).toBe(true);
    }
  );

  it("fails a truncated Content-Length body and discards", async () => {
    const { client, conns } = setup((_h, c) => {
      c.server.write("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc");
      c.server.end();
    });
    const res = await client.request(get("/"));
    await expect(text(res.body)).rejects.toThrow();
    await tick();
    expect(conns[0].client.destroyed).toBe(true);
  });

  it("skips interim 100/103 responses", async () => {
    const { client } = setup((_h, c) =>
      c.server.write(
        "HTTP/1.1 103 Early Hints\r\nLink: </a.css>\r\n\r\nHTTP/1.1 100 Continue\r\n\r\n" +
          ok("done")
      )
    );
    const res = await client.request(get("/"));
    expect(res.status).toBe(200);
    expect(await text(res.body)).toBe("done");
  });

  it("treats HEAD, 204 and 304 as bodiless and keeps the stream", async () => {
    let n = 0;
    const { client, conns } = setup((_h, c) => {
      n++;
      c.server.write(
        n === 1
          ? "HTTP/1.1 200 OK\r\nContent-Length: 1234\r\n\r\n"
          : n === 2
            ? "HTTP/1.1 204 No Content\r\n\r\n"
            : "HTTP/1.1 304 Not Modified\r\nContent-Length: 50\r\n\r\n"
      );
    });
    await text((await client.request({ ...get("/"), method: "HEAD" })).body);
    await tick();
    await text((await client.request(get("/"))).body);
    await tick();
    await text((await client.request(get("/"))).body);
    expect(conns).toHaveLength(1);
  });

  it.each([
    ["CONNECT", { method: "CONNECT", target: "/" }],
    ["absolute-form", { method: "GET", target: "http://127.0.0.1:5173/" }],
    ["authority-form", { method: "GET", target: "127.0.0.1:5173" }],
    ["scheme-relative", { method: "GET", target: "//evil/" }],
    ["lowercase method", { method: "get", target: "/" }],
  ])("rejects %s with 400 before opening a stream", async (_l, req) => {
    const { client, conns } = setup(() => {});
    await expect(
      client.request({ ...req, headers: [["Host", "x"]] })
    ).rejects.toMatchObject({ status: 400 });
    expect(conns).toHaveLength(0);
  });

  it("rejects non-WebSocket upgrades, missing Host and header injection with 400", async () => {
    const { client, conns } = setup(() => {});
    await expect(
      client.request(get("/", [["Upgrade", "h2c"]]))
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.request({ method: "GET", target: "/", headers: [] })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.request(get("/", [["X-A", "1\r\nX-B: 2"]]))
    ).rejects.toMatchObject({ status: 400 });
    expect(conns).toHaveLength(0);
  });
});

describe("request bodies and aborts", () => {
  it("sends Buffer bodies with Content-Length and streams with chunked framing", async () => {
    const { client, conns } = setup((_h, c) => c.server.write(ok("k")));
    await text(
      (
        await client.request({
          ...get("/"),
          method: "POST",
          body: Buffer.from("abc"),
        })
      ).body
    );
    await tick();
    await text(
      (
        await client.request({
          ...get("/"),
          method: "POST",
          body: Readable.from([Buffer.from("he"), Buffer.from("llo")]),
          bodyLength: null,
        })
      ).body
    );
    expect(conns[0].received).toContain("Content-Length: 3\r\n\r\nabc");
    expect(conns[0].received).toContain(
      "Transfer-Encoding: chunked\r\n\r\n2\r\nhe\r\n3\r\nllo\r\n0\r\n\r\n"
    );
  });

  it("destroys the stream when the caller aborts mid-body", async () => {
    const { client, conns } = setup((_h, c) =>
      c.server.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial")
    );
    const controller = new AbortController();
    const res = await client.request(get("/"), controller.signal);
    controller.abort();
    await expect(text(res.body)).rejects.toThrow();
    await tick();
    expect(conns[0].client.destroyed).toBe(true);
    expect(client.stats()).toMatchObject({ http: 0, idle: 0 });
  });

  it("destroys the stream when the consumer drops the body", async () => {
    const { client, conns } = setup((_h, c) =>
      c.server.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial")
    );
    const res = await client.request(get("/"));
    res.body.destroy();
    await tick();
    expect(conns[0].client.destroyed).toBe(true);
  });

  it("maps a refused tunnel to 502 without retrying elsewhere", async () => {
    const { client, refuse } = setup(() => {});
    refuse();
    const error = await client.request(get("/")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StreamHttpError);
    expect(error).toMatchObject({ status: 502, code: "connect_failed" });
    expect(client.stats().http).toBe(0);
  });
});

describe("SSE", () => {
  const sseHead =
    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";

  it("uses its own quota, asks for Connection: close and never pools", async () => {
    const { client, conns } = setup(
      (_h, c) => c.server.write(sseHead + "6\r\ndata:1\r\n"),
      {
        maxSseStreams: 2,
        queueTimeoutMs: 30,
      }
    );
    const accept: Array<[string, string]> = [["Accept", "text/event-stream"]];
    const one = await client.request(get("/events", accept));
    const two = await client.request(get("/events", accept));
    expect(one.sse && two.sse).toBe(true);
    expect(client.stats()).toMatchObject({ sse: 2, http: 0 });
    expect(conns[0].received).toContain("Connection: close");
    await expect(client.request(get("/events", accept))).rejects.toMatchObject({
      status: 503,
      code: "sse_quota",
    });
    // Plain requests are unaffected by a full SSE quota.
    const plain = setup((_h, c) => c.server.write(ok("x")));
    expect((await plain.client.request(get("/"))).status).toBe(200);
    one.body.destroy();
    await tick();
    expect(client.stats().sse).toBe(1);
    expect(client.stats().idle).toBe(0);
  });

  it("moves an unannounced event stream off the keep-alive quota and discards it after", async () => {
    const { client, conns } = setup((_h, c) =>
      c.server.write(sseHead + "0\r\n\r\n")
    );
    const res = await client.request(get("/"));
    expect(res.sse).toBe(true);
    expect(client.stats()).toMatchObject({ sse: 1, http: 0 });
    await text(res.body);
    await tick();
    expect(conns[0].client.destroyed).toBe(true);
    expect(client.stats()).toMatchObject({ sse: 0, http: 0, idle: 0 });
  });
});

describe("WebSocket upgrades", () => {
  const wsReq = {
    target: "/hmr",
    headers: [
      ["Host", "127.0.0.1:5173"],
      ["Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="],
      ["Sec-WebSocket-Version", "13"],
      ["Sec-WebSocket-Protocol", "vite-hmr"],
    ] as Array<[string, string]>,
  };

  it("returns the raw stream with coalesced head bytes and frees the slot on close", async () => {
    const { client, conns } = setup((_h, c) =>
      c.server.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\nFRAME1"
      )
    );
    const up = await client.upgradeWebSocket(wsReq);
    expect(up.status).toBe(101);
    if (!("stream" in up)) throw new Error("expected upgrade");
    expect(up.head.toString()).toBe("FRAME1");
    expect(conns[0].received).toMatch(
      /Connection: Upgrade\r\nUpgrade: websocket\r\n/
    );
    expect(client.stats().ws).toBe(1);
    up.stream.resume();
    const echoed = new Promise<string>((r) =>
      up.stream.once("data", (d: Buffer) => r(d.toString()))
    );
    conns[0].server.write("FRAME2");
    expect(await echoed).toBe("FRAME2");
    up.stream.destroy();
    await tick();
    expect(client.stats().ws).toBe(0);
  });

  it("returns non-101 answers as responses and discards the stream", async () => {
    const { client, conns } = setup((_h, c) =>
      c.server.write(
        "HTTP/1.1 400 Bad Request\r\nContent-Length: 4\r\n\r\nnope"
      )
    );
    const res = await client.upgradeWebSocket(wsReq);
    if (!("body" in res)) throw new Error("expected response");
    expect(res.status).toBe(400);
    expect(await text(res.body)).toBe("nope");
    await tick();
    expect(conns[0].client.destroyed).toBe(true);
  });

  it("rejects a 101 that is not a WebSocket upgrade", async () => {
    const { client } = setup((_h, c) =>
      c.server.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n\r\n"
      )
    );
    await expect(client.upgradeWebSocket(wsReq)).rejects.toMatchObject({
      status: 502,
    });
  });

  it("rejects incomplete handshakes with 400 and enforces the WS quota", async () => {
    const { client } = setup(() => {}, {
      maxWebSockets: 1,
      queueTimeoutMs: 30,
    });
    await expect(
      client.upgradeWebSocket({ ...wsReq, headers: [["Host", "x"]] })
    ).rejects.toMatchObject({ status: 400 });
    void client.upgradeWebSocket(wsReq).catch(() => {});
    await tick();
    await expect(client.upgradeWebSocket(wsReq)).rejects.toMatchObject({
      status: 503,
      code: "ws_quota",
    });
  });

  it("reclaims idle keep-alive streams when a total cap is reached", async () => {
    const { client, conns } = setup(
      (head, c) =>
        c.server.write(
          head.includes("/hmr")
            ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
            : ok("x")
        ),
      { maxTotalStreams: 1 }
    );
    await text((await client.request(get("/"))).body);
    await tick();
    expect(client.stats().idle).toBe(1);
    const up = await client.upgradeWebSocket(wsReq);
    expect(up.status).toBe(101);
    expect(conns[0].client.destroyed).toBe(true);
    expect(client.stats()).toMatchObject({ idle: 0, http: 0, ws: 1 });
  });
});
