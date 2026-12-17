/**
 * Regressions from the PR #1706 owner reviews: connect-signal scoping,
 * bodiless WebSocket rejections, empty request bodies, HEAD lengths, head
 * read bounds and upgraded-splice lifecycles.
 */
import { duplexPair, PassThrough, type Duplex } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import { ByteReader, spliceDuplex } from "../../src/previews/http1.js";
import {
  StreamHttpClient,
  type ConnectStream,
} from "../../src/previews/stream-http-client.js";

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

let active: StreamHttpClient | null = null;
afterEach(() => active?.close());

/**
 * Like the runner's `grantedPortStream`, the fake binds the signal it was
 * dialed with to the stream's whole lifetime.
 */
function lifetimeBoundHarness(
  respond: (head: string, server: Duplex) => void,
  options: { connectTimeoutMs?: number } = {}
) {
  const servers: Duplex[] = [];
  const clients: Duplex[] = [];
  const heads: string[] = [];
  const connect: ConnectStream = async (signal) => {
    signal?.throwIfAborted();
    const [client, server] = duplexPair();
    signal?.addEventListener("abort", () => client.destroy(), { once: true });
    servers.push(server);
    clients.push(client);
    let pending = "";
    server.on("data", (chunk: Buffer) => {
      pending += chunk.toString("latin1");
      let end: number;
      while ((end = pending.indexOf("\r\n\r\n")) >= 0) {
        const head = pending.slice(0, end);
        pending = pending.slice(end + 4);
        if (/^[A-Z]+ \/\S* HTTP\/1\.1/.test(head)) {
          heads.push(head);
          respond(head, server);
        }
      }
    });
    server.on("error", () => {});
    return { stream: client, lease: { pid: 7, startTime: "boot" } };
  };
  const client = new StreamHttpClient({ connectStream: connect, ...options });
  active = client;
  return { client, servers, clients, heads };
}

const host: Array<[string, string]> = [["Host", "127.0.0.1:5173"]];
const wsHeaders: Array<[string, string]> = [
  ...host,
  ["Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="],
  ["Sec-WebSocket-Version", "13"],
];

describe("connect signal scope", () => {
  it("does not end a WebSocket when the connect timeout would have fired", async () => {
    const { client, clients } = lifetimeBoundHarness(
      (_h, server) =>
        server.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
        ),
      { connectTimeoutMs: 30 }
    );
    const up = await client.upgradeWebSocket({
      target: "/hmr",
      headers: wsHeaders,
    });
    expect(up.status).toBe(101);
    await tick(80);
    expect(clients[0]!.destroyed).toBe(false);
  });

  it("does not end a pooled stream when the request that opened it aborts", async () => {
    const { client, clients } = lifetimeBoundHarness((_h, server) =>
      server.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
    );
    const first = new AbortController();
    const res = await client.request(
      { method: "GET", target: "/", headers: host },
      first.signal
    );
    expect(await text(res.body)).toBe("ok");
    await tick();
    first.abort();
    await tick();
    expect(clients[0]!.destroyed).toBe(false);
    const again = await client.request({
      method: "GET",
      target: "/",
      headers: host,
    });
    expect(await text(again.body)).toBe("ok");
    expect(client.stats().reuses).toBe(1);
  });
});

describe("bodiless WebSocket rejections", () => {
  it("treats a 304 with Content-Length as bodiless and frees the slot", async () => {
    const { client, clients } = lifetimeBoundHarness((_h, server) =>
      server.write("HTTP/1.1 304 Not Modified\r\nContent-Length: 50\r\n\r\n")
    );
    const res = await client.upgradeWebSocket({
      target: "/hmr",
      headers: wsHeaders,
    });
    if (!("body" in res)) throw new Error("expected a response");
    expect(res.status).toBe(304);
    expect(res.bodyLength).toBe(0);
    expect(await text(res.body)).toBe("");
    await tick();
    expect(clients[0]!.destroyed).toBe(true);
    expect(client.stats().ws).toBe(0);
  });

  it("frees the slot when the caller aborts an unread rejection", async () => {
    const { client } = lifetimeBoundHarness((_h, server) =>
      server.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 4\r\n\r\n")
    );
    const abort = new AbortController();
    const res = await client.upgradeWebSocket(
      { target: "/hmr", headers: wsHeaders },
      abort.signal
    );
    expect(res.status).toBe(403);
    expect(client.stats().ws).toBe(1);
    abort.abort();
    await tick();
    expect(client.stats().ws).toBe(0);
  });
});

describe("request and response lengths", () => {
  it("sends Content-Length: 0 for an empty POST", async () => {
    const { client, heads } = lifetimeBoundHarness((_h, server) =>
      server.write("HTTP/1.1 204 No Content\r\n\r\n")
    );
    await text(
      (await client.request({ method: "POST", target: "/", headers: host }))
        .body
    );
    expect(heads[0]).toMatch(/\r\nContent-Length: 0(\r\n|$)/);
  });

  it("does not add Content-Length to an empty GET", async () => {
    const { client, heads } = lifetimeBoundHarness((_h, server) =>
      server.write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
    );
    await text(
      (await client.request({ method: "GET", target: "/", headers: host })).body
    );
    expect(heads[0]).not.toMatch(/Content-Length/i);
  });

  it("reports the declared length of a HEAD response", async () => {
    const { client } = lifetimeBoundHarness((_h, server) =>
      server.write("HTTP/1.1 200 OK\r\nContent-Length: 1234\r\n\r\n")
    );
    const res = await client.request({
      method: "HEAD",
      target: "/",
      headers: host,
    });
    expect(res.bodyLength).toBe(1234);
    expect(await text(res.body)).toBe("");
  });
});

describe("ByteReader.readHead bounds", () => {
  it("refuses a stream of empty lines before the request line", async () => {
    const stream = new PassThrough();
    const reader = new ByteReader(stream);
    stream.write("\r\n\r\n\r\n\r\nGET / HTTP/1.1\r\n\r\n");
    await expect(
      reader.readHead({
        maxBytes: 1024,
        status: 400,
        skipLeadingCrlf: true,
        timeoutMs: 1_000,
      })
    ).rejects.toMatchObject({ code: "leading_crlf" });
  });

  it("times out a head trickled past its deadline", async () => {
    const stream = new PassThrough();
    const reader = new ByteReader(stream);
    stream.write("G");
    const timer = setInterval(() => stream.write("E"), 10);
    try {
      await expect(
        reader.readHead({ maxBytes: 1024, status: 400, timeoutMs: 60 })
      ).rejects.toMatchObject({ code: "head_timeout" });
    } finally {
      clearInterval(timer);
    }
  });

  it("starts the head deadline at its first byte, not before", async () => {
    const stream = new PassThrough();
    const reader = new ByteReader(stream);
    // Idle for 80ms, then a head that takes 20ms to arrive: well inside a
    // 50ms head deadline counted from its first byte.
    setTimeout(() => stream.write("GET / HT"), 80);
    setTimeout(() => stream.write("TP/1.1\r\n\r\n"), 100);
    await expect(
      reader.readHead({
        maxBytes: 1024,
        status: 400,
        firstByteTimeoutMs: 1_000,
        timeoutMs: 50,
      })
    ).resolves.toBe("GET / HTTP/1.1");
  });
});

describe("spliceDuplex", () => {
  it("ends the browser side when the upstream closed before splicing", async () => {
    const [browser, browserPeer] = duplexPair();
    const [upstream] = duplexPair();
    upstream.destroy();
    await tick();
    let ended = false;
    browserPeer.on("end", () => (ended = true));
    browserPeer.resume();
    spliceDuplex(browser, upstream, 50);
    await tick(80);
    expect(ended || browser.destroyed).toBe(true);
  });

  it("drops late bytes instead of tearing down a flushing close", async () => {
    const [a, aPeer] = duplexPair();
    const [b, bPeer] = duplexPair();
    aPeer.resume();
    bPeer.resume();
    spliceDuplex(a, b, 1_000);
    b.end();
    await tick();
    // `a`'s side keeps talking after `b` stopped writing.
    aPeer.write("late");
    await tick();
    expect(a.destroyed).toBe(false);
  });
});
