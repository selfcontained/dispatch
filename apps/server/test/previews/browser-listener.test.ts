import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, Readable, type Duplex } from "node:stream";
import { text } from "node:stream/consumers";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  BrowserListener,
  type BrowserHandler,
  type BrowserListenerOptions,
} from "../../src/previews/browser-listener.js";
import { getHeader } from "../../src/previews/http1.js";

class RawClient {
  data = "";
  closed = false;
  private waiters: Array<() => void> = [];
  constructor(readonly socket: Duplex) {
    socket.on("data", (chunk: Buffer) => {
      this.data += chunk.toString("latin1");
      this.flush();
    });
    socket.on("close", () => {
      this.closed = true;
      this.flush();
    });
    socket.on("error", () => {});
  }
  private flush() {
    for (const wake of this.waiters.splice(0)) wake();
  }
  static async connect(port: number, ca?: Buffer): Promise<RawClient> {
    const socket = ca
      ? tls.connect({ port, host: "127.0.0.1", ca, servername: "localhost" })
      : net.connect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      socket.once(ca ? "secureConnect" : "connect", () => resolve());
      socket.once("error", reject);
    });
    return new RawClient(socket);
  }
  async waitFor(predicate: (data: string) => boolean, timeoutMs = 3_000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this.data)) {
      if (this.closed)
        throw new Error(`closed; got ${JSON.stringify(this.data)}`);
      if (Date.now() > deadline)
        throw new Error(`timeout; got ${JSON.stringify(this.data)}`);
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 50);
      });
    }
  }
  async waitClosed(timeoutMs = 3_000) {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed) {
      if (Date.now() > deadline) throw new Error("socket still open");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  /** Take one Content-Length response off the front of the buffer. */
  async response(): Promise<{ status: number; head: string; body: string }> {
    await this.waitFor((d) => d.includes("\r\n\r\n"));
    const end = this.data.indexOf("\r\n\r\n");
    const head = this.data.slice(0, end);
    const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
    await this.waitFor((d) => d.length >= end + 4 + length);
    const body = this.data.slice(end + 4, end + 4 + length);
    this.data = this.data.slice(end + 4 + length);
    return { status: Number(head.split(" ")[1]), head, body };
  }
}

const listeners: BrowserListener[] = [];
const clients: RawClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.socket.destroy();
  await Promise.all(listeners.splice(0).map((l) => l.close()));
});

async function start(
  handler: Partial<BrowserHandler>,
  options: Partial<BrowserListenerOptions> = {}
) {
  const listener = new BrowserListener({
    tls: null,
    listenHosts: ["127.0.0.1"],
    handler: {
      onHttpRequest: async (ex) => ex.respond({ status: 200, body: "ok" }),
      onWsUpgrade: async (ex) => ex.reject({ status: 404 }),
      ...handler,
    },
    drainTimeoutMs: 200,
    ...options,
  });
  listeners.push(listener);
  const bound = await listener.listen();
  return { listener, bound };
}

async function client(port: number, ca?: Buffer) {
  const c = await RawClient.connect(port, ca);
  clients.push(c);
  return c;
}

let certDir = "";
let certs: Array<{ cert: Buffer; key: Buffer }> = [];
const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

beforeAll(() => {
  if (!hasOpenssl) return;
  certDir = mkdtempSync(join(tmpdir(), "preview-listener-test-"));
  certs = [0, 1].map((i) => {
    const key = join(certDir, `key${i}.pem`);
    const cert = join(certDir, `cert${i}.pem`);
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "1",
        "-subj",
        `/CN=preview-${i}`,
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
      ],
      { stdio: "ignore" }
    );
    return { cert: readFileSync(cert), key: readFileSync(key) };
  });
});
afterAll(() => {
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

describe("HTTP/1.1 serving", () => {
  it("keeps one connection alive across requests and streams chunked bodies", async () => {
    let n = 0;
    const { bound } = await start({
      onHttpRequest: async (ex) => {
        n++;
        if (n === 1) return ex.respond({ status: 200, body: "one" });
        await ex.respond({
          status: 200,
          headers: [["Content-Type", "text/plain"]],
          body: Readable.from([Buffer.from("tw"), Buffer.from("o")]),
        });
      },
    });
    const c = await client(bound.port);
    c.socket.write("GET /1 HTTP/1.1\r\nHost: x\r\n\r\n");
    expect((await c.response()).body).toBe("one");
    c.socket.write("GET /2 HTTP/1.1\r\nHost: x\r\n\r\n");
    await c.waitFor((d) => d.endsWith("0\r\n\r\n"));
    expect(c.data).toContain("Transfer-Encoding: chunked");
    expect(c.data).toContain("2\r\ntw\r\n1\r\no\r\n0\r\n\r\n");
    expect(c.closed).toBe(false);
  });

  it("hands decoded chunked and length bodies to the handler", async () => {
    const bodies: Array<{ text: string; length: number | null }> = [];
    const { bound } = await start({
      onHttpRequest: async (ex) => {
        bodies.push({
          text: await text(ex.request.body),
          length: ex.request.bodyLength,
        });
        await ex.respond({ status: 204 });
      },
    });
    const c = await client(bound.port);
    c.socket.write(
      "POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n"
    );
    expect((await c.response()).status).toBe(204);
    c.socket.write("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\nhi");
    expect((await c.response()).status).toBe(204);
    expect(bodies).toEqual([
      { text: "abc", length: null },
      { text: "hi", length: 2 },
    ]);
  });

  it("answers Expect: 100-continue when the body is read", async () => {
    const { bound } = await start({
      onHttpRequest: async (ex) =>
        ex.respond({ status: 200, body: await text(ex.request.body) }),
    });
    const c = await client(bound.port);
    c.socket.write(
      "PUT / HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nExpect: 100-continue\r\n\r\n"
    );
    await c.waitFor((d) => d.startsWith("HTTP/1.1 100 Continue\r\n\r\n"));
    c.socket.write("data");
    await c.waitFor((d) => d.endsWith("data"));
  });

  it("closes after Connection: close and HTTP/1.0", async () => {
    const { bound } = await start({});
    for (const req of [
      "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
      "GET / HTTP/1.0\r\n\r\n",
    ]) {
      const c = await client(bound.port);
      c.socket.write(req);
      const res = await c.response();
      expect(res.head).toContain("Connection: close");
      await c.waitClosed();
    }
  });

  it.each([
    [
      "TE + CL",
      "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n",
      400,
    ],
    [
      "conflicting CL",
      "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n",
      400,
    ],
    [
      "unsupported TE",
      "POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: gzip\r\n\r\n",
      400,
    ],
    ["absolute-form", "GET http://127.0.0.1/ HTTP/1.1\r\nHost: x\r\n\r\n", 400],
    ["asterisk-form", "OPTIONS * HTTP/1.1\r\nHost: x\r\n\r\n", 400],
    ["CONNECT", "CONNECT 127.0.0.1:22 HTTP/1.1\r\nHost: x\r\n\r\n", 400],
    [
      "h2c upgrade",
      "GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n",
      400,
    ],
    [
      "websocket on POST",
      "POST / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      400,
    ],
    ["missing Host", "GET / HTTP/1.1\r\n\r\n", 400],
    ["repeated Host", "GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n", 400],
    ["obs-fold", "GET / HTTP/1.1\r\nHost: x\r\nX-A: 1\r\n folded\r\n\r\n", 400],
    ["bare LF", "GET / HTTP/1.1\nHost: x\r\n\r\n", 400],
    ["HTTP/2 preface", "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", 400],
    [
      "unknown Expect",
      "GET / HTTP/1.1\r\nHost: x\r\nExpect: magic\r\n\r\n",
      417,
    ],
  ])("rejects %s and closes", async (_label, request, status) => {
    let called = false;
    const { bound } = await start({
      onHttpRequest: async (ex) => {
        called = true;
        await ex.respond({ status: 200 });
      },
    });
    const c = await client(bound.port);
    c.socket.write(request);
    expect((await c.response()).status).toBe(status);
    await c.waitClosed();
    expect(called).toBe(false);
  });

  it("rejects oversized heads with 431", async () => {
    const { bound } = await start({}, { maxHeaderBytes: 1024 });
    const c = await client(bound.port);
    c.socket.write(
      `GET / HTTP/1.1\r\nHost: x\r\nX-Big: ${"a".repeat(4096)}\r\n\r\n`
    );
    expect((await c.response()).status).toBe(431);
  });

  it("drops idle keep-alive connections silently", async () => {
    const { bound } = await start({}, { keepAliveTimeoutMs: 50 });
    const c = await client(bound.port);
    c.socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    await c.response();
    await c.waitClosed();
    expect(c.data).toBe("");
  });

  it("runs async authorize before the handler and refuses with its response", async () => {
    let handled = 0;
    const { bound } = await start({
      authorize: async (req) => {
        await new Promise((r) => setTimeout(r, 20));
        return getHeader(req.headers, "cookie") === "ok"
          ? null
          : { status: 401 };
      },
      onHttpRequest: async (ex) => {
        handled++;
        await ex.respond({ status: 200, body: "in" });
      },
    });
    const c = await client(bound.port);
    c.socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    expect((await c.response()).status).toBe(401);
    expect(handled).toBe(0);
    const d = await client(bound.port);
    d.socket.write("GET / HTTP/1.1\r\nHost: x\r\nCookie: ok\r\n\r\n");
    expect((await d.response()).body).toBe("in");
  });

  it("answers 502 when the handler throws before responding, 500 when it never responds", async () => {
    let n = 0;
    const { bound } = await start({
      onHttpRequest: async () => {
        if (n++ === 0) throw new Error("boom");
      },
    });
    const a = await client(bound.port);
    a.socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    expect((await a.response()).status).toBe(502);
    const b = await client(bound.port);
    b.socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    expect((await b.response()).status).toBe(500);
  });

  it("aborts the request signal when the browser disconnects", async () => {
    let aborted: Promise<void> | null = null;
    const { bound } = await start({
      onHttpRequest: async (ex) => {
        aborted = new Promise((r) =>
          ex.request.signal.addEventListener("abort", () => r())
        );
        await aborted;
      },
    });
    const c = await client(bound.port);
    c.socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    await new Promise((r) => setTimeout(r, 30));
    c.socket.destroy();
    await expect.poll(() => aborted).not.toBeNull();
    await aborted;
  });
});

describe("tombstone", () => {
  it("serves 410 with Clear-Site-Data cache+storage to HTTP and upgrades", async () => {
    const { listener, bound } = await start({});
    listener.setTombstone(true);
    for (const req of [
      "GET / HTTP/1.1\r\nHost: x\r\n\r\n",
      "GET /hmr HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
    ]) {
      const c = await client(bound.port);
      c.socket.write(req);
      const res = await c.response();
      expect(res.status).toBe(410);
      expect(res.head).toContain('Clear-Site-Data: "cache", "storage"');
      expect(res.head).not.toMatch(/cookies/);
      await c.waitClosed();
    }
  });
});

describe("binding and lifecycle", () => {
  it("reuses one ephemeral port across hosts and reports partial bind failures", async () => {
    const ipv6 = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once("error", () => resolve(false));
      probe.listen(0, "::1", () => probe.close(() => resolve(true)));
    });
    const hosts = ["127.0.0.1", ...(ipv6 ? ["[::1]"] : []), "192.0.2.123"];
    const { bound } = await start({}, { listenHosts: hosts });
    expect(bound.hosts).toEqual(["127.0.0.1", ...(ipv6 ? ["::1"] : [])]);
    expect(bound.failed.map((f) => f.host)).toEqual(["192.0.2.123"]);
    if (ipv6) {
      const socket = net.connect(bound.port, "::1");
      await new Promise((r) => socket.once("connect", r));
      const c = new RawClient(socket);
      clients.push(c);
      c.socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
      expect((await c.response()).status).toBe(200);
    }
  });

  it("fails when no host can bind", async () => {
    const listener = new BrowserListener({
      tls: null,
      listenHosts: ["192.0.2.124"],
      handler: { onHttpRequest: async () => {}, onWsUpgrade: async () => {} },
    });
    await expect(listener.listen()).rejects.toThrow(/could not bind/);
  });

  it("rejects hostnames as listen hosts", () => {
    expect(
      () =>
        new BrowserListener({
          tls: null,
          listenHosts: ["localhost"],
          handler: {
            onHttpRequest: async () => {},
            onWsUpgrade: async () => {},
          },
        })
    ).toThrow(/IP literal/);
  });

  it("closes idle sockets at once, drains in-flight exchanges, then refuses", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { listener, bound } = await start(
      {
        onHttpRequest: async (ex) => {
          if (ex.request.target === "/slow") await gate;
          await ex.respond({ status: 200, body: "done" });
        },
      },
      { drainTimeoutMs: 2_000 }
    );
    const idle = await client(bound.port);
    idle.socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    await idle.response();
    const busy = await client(bound.port);
    busy.socket.write("GET /slow HTTP/1.1\r\nHost: x\r\n\r\n");
    await new Promise((r) => setTimeout(r, 30));
    const closing = listener.close();
    await idle.waitClosed();
    setTimeout(release, 50);
    const res = await busy.response();
    expect(res.body).toBe("done");
    expect(res.head).toContain("Connection: close");
    await closing;
    expect(listener.connectionCount).toBe(0);
    await expect(RawClient.connect(bound.port)).rejects.toThrow();
  });
});

describe.skipIf(!hasOpenssl)("TLS + WebSocket", () => {
  it("upgrades after async auth with subprotocols and coalesced heads both ways", async () => {
    const upstreamSeen: string[] = [];
    const { bound } = await start(
      {
        authorize: async () => {
          await new Promise((r) => setTimeout(r, 20));
          return null;
        },
        onWsUpgrade: async (ex) => {
          const [proxySide, upstreamSide] = duplexPair();
          upstreamSide.on("data", (d: Buffer) => {
            upstreamSeen.push(d.toString());
            upstreamSide.write(`echo:${d}`);
          });
          ex.accept({
            headers: [
              ["Sec-WebSocket-Accept", "abc"],
              [
                "Sec-WebSocket-Protocol",
                getHeader(ex.request.headers, "sec-websocket-protocol")!.split(
                  ","
                )[0],
              ],
              ["Connection", "keep-alive"],
            ],
            stream: proxySide,
            head: Buffer.from("UPSTREAM-HEAD"),
          });
        },
      },
      { tls: certs[0] }
    );
    const c = await client(bound.port, certs[0].cert);
    c.socket.write(
      "GET /hmr HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        "Sec-WebSocket-Protocol: vite-hmr, other\r\n\r\nBROWSER-HEAD"
    );
    await c.waitFor((d) => d.includes("echo:BROWSER-HEAD"));
    expect(c.data).toMatch(/^HTTP\/1\.1 101 Switching Protocols\r\n/);
    expect(c.data).toContain("Sec-WebSocket-Protocol: vite-hmr\r\n");
    expect(c.data).toContain(
      "Connection: Upgrade\r\nUpgrade: websocket\r\n\r\nUPSTREAM-HEAD"
    );
    expect(c.data).not.toContain("keep-alive");
    c.socket.write("frame-2");
    await c.waitFor((d) => d.includes("echo:frame-2"));
    expect(upstreamSeen.join("")).toBe("BROWSER-HEADframe-2");
  });

  it("refuses upgrades from authorize with 401/403 and closes", async () => {
    let upgraded = false;
    const { bound } = await start(
      {
        authorize: async (req) => {
          await new Promise((r) => setTimeout(r, 20));
          return { status: getHeader(req.headers, "cookie") ? 403 : 401 };
        },
        onWsUpgrade: async () => {
          upgraded = true;
        },
      },
      { tls: certs[0] }
    );
    for (const [cookie, status] of [
      ["", 401],
      ["Cookie: x\r\n", 403],
    ] as const) {
      const c = await client(bound.port, certs[0].cert);
      c.socket.write(
        `GET /hmr HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${cookie}\r\n`
      );
      expect((await c.response()).status).toBe(status);
      await c.waitClosed();
    }
    expect(upgraded).toBe(false);
  });

  it("renews the TLS context without rebinding", async () => {
    const { listener, bound } = await start({}, { tls: certs[0] });
    const subject = async (ca: Buffer) => {
      const socket = tls.connect({
        port: bound.port,
        host: "127.0.0.1",
        ca,
        servername: "localhost",
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("secureConnect", () => resolve());
        socket.once("error", reject);
      });
      const cn = socket.getPeerCertificate().subject.CN;
      socket.destroy();
      return cn;
    };
    expect(await subject(certs[0].cert)).toBe("preview-0");
    listener.updateTls(certs[1]);
    expect(await subject(certs[1].cert)).toBe("preview-1");
    expect(listener.port).toBe(bound.port);
  });
});
