/**
 * Milestone 1B multi-runtime proof: the preview browser listener + stream-only
 * HTTP/1.1/WS client + header hygiene, run unchanged on Node, Bun and a
 * `bun build --compile` binary.
 *
 * Topology:
 *   raw TLS "browser"  ->  BrowserListener (TLS, async auth)  ->  forwarder
 *     ->  StreamHttpClient  ->  connectStream (plain Duplex carrier)  ->
 *     Node `http` upstream dev server (child process, its own port)
 *
 * The proxy is told the target is 127.0.0.1:<decoyPort>, where a
 * controller-side decoy listens and counts connections. Any direct dial (the
 * Bun `http.Agent` bypass) would land on the decoy; the proof requires zero.
 *
 * Prints one JSON object; exits non-zero on failure.
 *   PREVIEW_PROOF_UPSTREAM  path to upstream-dev-server.mjs
 *   PREVIEW_PROOF_NODE      node executable for the upstream (default `node`)
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { BrowserListener } from "../../../../apps/server/src/previews/browser-listener.js";
import { createPreviewForwarder } from "../../../../apps/server/src/previews/preview-forwarder.js";
import {
  StreamHttpClient,
  type ConnectStream,
} from "../../../../apps/server/src/previews/stream-http-client.js";

const SESSION = "dispatch_session=valid";
const AUTH_DELAY_MS = 20;

function fail(message: string): never {
  throw new Error(message);
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- certificates --------------------------------------------------------

function makeCertificate(dir: string): { cert: Buffer; key: Buffer } {
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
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
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "ignore" }
  );
  return { cert: readFileSync(cert), key: readFileSync(key) };
}

// --- upstream + decoy ----------------------------------------------------

async function startUpstream(
  decoyPort: number
): Promise<{ port: number; child: ChildProcess }> {
  const script =
    process.env.PREVIEW_PROOF_UPSTREAM ??
    fileURLToPath(new URL("./upstream-dev-server.mjs", import.meta.url));
  const child = spawn(process.env.PREVIEW_PROOF_NODE ?? "node", [script], {
    env: { ...process.env, DECOY_PORT: String(decoyPort) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise<number>((resolve, reject) => {
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const line = out.split("\n")[0];
      if (out.includes("\n")) resolve(JSON.parse(line).port);
    });
    child.once("exit", (code) => reject(new Error(`upstream exited ${code}`)));
    setTimeout(() => reject(new Error("upstream start timeout")), 10_000);
  });
  return { port, child };
}

async function startDecoy(): Promise<{
  server: net.Server;
  port: number;
  hits: () => number;
}> {
  let hits = 0;
  const server = net.createServer((socket) => {
    hits++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    port: (server.address() as net.AddressInfo).port,
    hits: () => hits,
  };
}

/**
 * Stand-in for the runner data tunnel: a plain `Duplex` (no setKeepAlive,
 * no socket methods) whose far end happens to be the upstream's real port.
 */
function plainDuplexOver(socket: net.Socket): Duplex {
  const duplex = new Duplex({
    read() {
      socket.resume();
    },
    write(chunk, _encoding, callback) {
      socket.write(chunk, callback);
    },
    final(callback) {
      socket.end();
      callback();
    },
    destroy(error, callback) {
      socket.destroy();
      callback(error);
    },
  });
  socket.on("data", (chunk) => {
    if (!duplex.push(chunk)) socket.pause();
  });
  socket.on("end", () => duplex.push(null));
  socket.on("error", (error) => duplex.destroy(error));
  socket.on("close", (hadError) => {
    if (hadError) duplex.destroy(new Error("carrier failed"));
  });
  return duplex;
}

function carrier(
  upstreamPort: number,
  upstreamPid: number,
  mode: () => "ok" | "refuse" | "fail"
): { connect: ConnectStream; attempts: () => number } {
  let attempts = 0;
  const connect: ConnectStream = async (signal) => {
    attempts++;
    await sleep(2);
    signal?.throwIfAborted();
    const current = mode();
    if (current === "refuse") throw new Error("forbidden: lease mismatch");
    if (current === "fail") {
      const broken = new Duplex({
        read() {},
        write(_c, _e, cb) {
          cb(new Error("tunnel reset"));
        },
      });
      setImmediate(() => broken.destroy(new Error("tunnel reset")));
      return {
        stream: broken,
        lease: { pid: upstreamPid, startTime: "proof" },
      };
    }
    const socket = net.connect(upstreamPort, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    return {
      stream: plainDuplexOver(socket),
      lease: { pid: upstreamPid, startTime: "proof" },
    };
  };
  return { connect, attempts: () => attempts };
}

// --- independent raw browser client ---------------------------------------

class RawBrowser {
  buffer = Buffer.alloc(0);
  private wake: (() => void) | null = null;
  closed = false;
  constructor(readonly socket: Duplex) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.wake?.();
    });
    socket.on("close", () => {
      this.closed = true;
      this.wake?.();
    });
    socket.on("error", () => {});
  }

  static async open(port: number, ca: Buffer | null): Promise<RawBrowser> {
    const socket = ca
      ? tls.connect({
          port,
          host: "127.0.0.1",
          ca,
          servername: "localhost",
          ALPNProtocols: ["http/1.1"],
        })
      : net.connect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      socket.once(ca ? "secureConnect" : "connect", () => resolve());
      socket.once("error", reject);
    });
    return new RawBrowser(socket);
  }

  async until(predicate: () => boolean, timeoutMs = 5_000, label = "data") {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (this.closed) fail(`connection closed waiting for ${label}`);
      const left = deadline - Date.now();
      if (left <= 0) fail(`timeout waiting for ${label}`);
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        setTimeout(resolve, Math.min(left, 100));
      });
      this.wake = null;
    }
  }

  take(n: number): Buffer {
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }

  async head(): Promise<{
    status: number;
    headers: Map<string, string[]>;
    raw: string;
  }> {
    await this.until(() => this.buffer.includes("\r\n\r\n"), 5_000, "head");
    const end = this.buffer.indexOf("\r\n\r\n");
    const raw = this.take(end + 4).toString("latin1");
    const [statusLine, ...lines] = raw.trimEnd().split("\r\n");
    const headers = new Map<string, string[]>();
    for (const line of lines) {
      const i = line.indexOf(":");
      const name = line.slice(0, i).toLowerCase();
      headers.set(name, [
        ...(headers.get(name) ?? []),
        line.slice(i + 1).trim(),
      ]);
    }
    return { status: Number(statusLine.split(" ")[1]), headers, raw };
  }

  /** Read a full response with an independent CL / chunked decoder. */
  async response(): Promise<{
    status: number;
    headers: Map<string, string[]>;
    body: Buffer;
  }> {
    const head = await this.head();
    const length = head.headers.get("content-length")?.[0];
    if (length !== undefined) {
      const n = Number(length);
      await this.until(() => this.buffer.length >= n, 5_000, "body");
      return { ...head, body: this.take(n) };
    }
    if (head.headers.get("transfer-encoding")?.[0] === "chunked") {
      const parts: Buffer[] = [];
      for (;;) {
        await this.until(() => this.buffer.includes("\r\n"), 5_000, "chunk");
        const lineEnd = this.buffer.indexOf("\r\n");
        const size = parseInt(
          this.take(lineEnd + 2)
            .toString()
            .trim(),
          16
        );
        await this.until(
          () => this.buffer.length >= size + 2,
          5_000,
          "chunk data"
        );
        const data = this.take(size + 2).subarray(0, size);
        if (size === 0) return { ...head, body: Buffer.concat(parts) };
        parts.push(data);
      }
    }
    return { ...head, body: Buffer.alloc(0) };
  }

  close() {
    this.socket.destroy();
  }
}

function wsFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  const mask = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  check(payload.length < 126, "frame too large for test helper");
  return Buffer.concat([
    Buffer.from([0x81, 0x80 | payload.length]),
    mask,
    masked,
  ]);
}

function readWsFrames(browser: RawBrowser): string[] {
  const out: string[] = [];
  for (;;) {
    const b = browser.buffer;
    if (b.length < 2) return out;
    let len = b[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (b.length < 4) return out;
      len = b.readUInt16BE(2);
      offset = 4;
    }
    if (b.length < offset + len) return out;
    out.push(b.subarray(offset, offset + len).toString());
    browser.take(offset + len);
  }
}

// --- scenarios -------------------------------------------------------------

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-preview-proof-"));
  const cleanups: Array<() => unknown> = [
    () => rmSync(dir, { recursive: true, force: true }),
  ];
  const result: Record<string, unknown> = {
    runtime:
      typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"
        ? `bun ${process.versions.bun}`
        : `node ${process.version}`,
    compiled:
      import.meta.url.includes("$bunfs") || import.meta.url.includes("~BUN"),
  };
  try {
    const { cert, key } = makeCertificate(dir);
    const decoy = await startDecoy();
    cleanups.push(() => decoy.server.close());
    const upstream = await startUpstream(decoy.port);
    cleanups.push(() => upstream.child.kill("SIGTERM"));
    const target = { host: "127.0.0.1", port: decoy.port };

    let mode: "ok" | "refuse" | "fail" = "ok";
    const tunnel = carrier(upstream.port, upstream.child.pid!, () => mode);
    const client = new StreamHttpClient({
      connectStream: tunnel.connect,
      maxHttpStreams: 6,
    });
    cleanups.push(() => client.close());
    let authCalls = 0;
    const makeListener = (useTls: boolean, c: StreamHttpClient) => {
      const listener: BrowserListener = new BrowserListener({
        tls: useTls ? { cert, key } : null,
        listenHosts: ["127.0.0.1"],
        handler: createPreviewForwarder({
          client: c,
          target,
          allowedHostnames: ["127.0.0.1", "localhost"],
          listenerPort: () => listener.port,
          authenticate: async (request) => {
            authCalls++;
            await sleep(AUTH_DELAY_MS);
            const cookie = request.headers.find(
              ([n]) => n.toLowerCase() === "cookie"
            )?.[1];
            return cookie?.includes(SESSION) ? null : { status: 401 };
          },
        }),
      });
      cleanups.push(() => listener.close());
      return listener;
    };
    const listener = makeListener(true, client);
    const bound = await listener.listen();
    const proxyOrigin = `https://127.0.0.1:${bound.port}`;
    const hostHeader = `127.0.0.1:${bound.port}`;

    const upstreamStats = async () => {
      const socket = net.connect(upstream.port, "127.0.0.1");
      await new Promise((r) => socket.once("connect", r));
      const raw = new RawBrowser(socket);
      socket.write(
        "GET /__stats HTTP/1.1\r\nHost: stats\r\nConnection: close\r\n\r\n"
      );
      const res = await raw.response();
      raw.close();
      return JSON.parse(res.body.toString());
    };

    // 1. Two keep-alive requests over one browser TLS socket and one pooled stream.
    {
      const browser = await RawBrowser.open(bound.port, cert);
      const get = (path: string) =>
        browser.socket.write(
          `GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nCookie: ${SESSION}; other=leak\r\n` +
            `Sec-Fetch-Site: same-origin\r\nSec-Fetch-Mode: cors\r\nSec-Fetch-Dest: empty\r\n` +
            `X-Forwarded-For: 6.6.6.6\r\nOrigin: ${proxyOrigin}\r\n\r\n`
        );
      get("/hello?n=1");
      const first = await browser.response();
      get("/hello?n=2");
      const second = await browser.response();
      const a = JSON.parse(first.body.toString());
      const b = JSON.parse(second.body.toString());
      check(
        first.status === 200 && second.status === 200,
        "keep-alive statuses"
      );
      check(
        a.connectionId === b.connectionId,
        "upstream connection was not reused"
      );
      check(
        client.stats().connects === 1 && client.stats().reuses === 1,
        `pool stats ${JSON.stringify(client.stats())}`
      );
      check(a.host === `127.0.0.1:${decoy.port}`, `upstream Host ${a.host}`);
      check(
        a.cookie === null && b.cookie === null,
        "cookie forwarded upstream"
      );
      check(!first.headers.has("set-cookie"), "Set-Cookie leaked downstream");
      check(!first.headers.has("strict-transport-security"), "HSTS leaked");
      check(
        !first.headers.has("access-control-allow-origin"),
        "foreign CORS kept"
      );
      check(
        first.headers.get("cache-control")?.[0] === "no-store",
        "no-store missing"
      );
      check(
        first.headers.get("x-frame-options")?.[0] === "SAMEORIGIN",
        "XFO not preserved"
      );
      check(
        first.headers.get("content-security-policy")?.[0] ===
          "frame-ancestors 'self'",
        "CSP not preserved"
      );
      const seen = (await upstreamStats()).seen.filter((s: { url: string }) =>
        s.url.startsWith("/hello")
      );
      check(
        seen.every(
          (s: { forwarded: unknown; origin: unknown }) =>
            s.forwarded === null &&
            s.origin === `http://127.0.0.1:${decoy.port}`
        ),
        "forwarding headers/origin not rewritten"
      );

      // Redirect rewrite + chunked passthrough on the same pooled stream.
      get("/redirect");
      const redirect = await browser.response();
      check(
        redirect.headers.get("location")?.[0] === `${proxyOrigin}/landing?x=1`,
        `Location ${redirect.headers.get("location")}`
      );
      get("/chunked");
      const chunked = await browser.response();
      check(chunked.body.toString() === "alpha-omega", "chunked body");
      check(client.stats().connects === 1, "pool opened extra streams");
      browser.close();
      result.keepAlive = {
        requests: 4,
        browserSockets: 1,
        upstreamStreams: client.stats().connects,
        reuses: client.stats().reuses,
        upstreamHost: a.host,
      };
    }

    // Policy refusals happen before any stream is opened.
    {
      const before = tunnel.attempts();
      const probe = async (request: string) => {
        const browser = await RawBrowser.open(bound.port, cert);
        browser.socket.write(request);
        const res = await browser.response();
        browser.close();
        return res.status;
      };
      const refusals = {
        noSession: await probe(
          `GET /hello HTTP/1.1\r\nHost: ${hostHeader}\r\n\r\n`
        ),
        rebinding: await probe(
          `GET /hello HTTP/1.1\r\nHost: attacker.example:${bound.port}\r\nCookie: ${SESSION}\r\n\r\n`
        ),
        wrongPort: await probe(
          `GET /hello HTTP/1.1\r\nHost: 127.0.0.1:1\r\nCookie: ${SESSION}\r\n\r\n`
        ),
        crossSiteRead: await probe(
          `GET /hello HTTP/1.1\r\nHost: ${hostHeader}\r\nCookie: ${SESSION}\r\nSec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: cors\r\nSec-Fetch-Dest: empty\r\n\r\n`
        ),
        crossSiteWrite: await probe(
          `POST /echo-body HTTP/1.1\r\nHost: ${hostHeader}\r\nCookie: ${SESSION}\r\nOrigin: https://evil.example\r\nContent-Length: 0\r\n\r\n`
        ),
        serviceWorker: await probe(
          `GET /sw.js HTTP/1.1\r\nHost: ${hostHeader}\r\nCookie: ${SESSION}\r\nService-Worker: script\r\n\r\n`
        ),
        smuggling: await probe(
          `POST /echo-body HTTP/1.1\r\nHost: ${hostHeader}\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`
        ),
        absoluteForm: await probe(
          `GET http://127.0.0.1:${decoy.port}/ HTTP/1.1\r\nHost: ${hostHeader}\r\n\r\n`
        ),
        connect: await probe(
          `CONNECT 127.0.0.1:${decoy.port} HTTP/1.1\r\nHost: ${hostHeader}\r\n\r\n`
        ),
        h2cUpgrade: await probe(
          `GET / HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n`
        ),
      };
      check(
        refusals.noSession === 401 &&
          refusals.rebinding === 403 &&
          refusals.wrongPort === 421 &&
          refusals.crossSiteRead === 403 &&
          refusals.crossSiteWrite === 403 &&
          refusals.serviceWorker === 403 &&
          refusals.smuggling === 400 &&
          refusals.absoluteForm === 400 &&
          refusals.connect === 400 &&
          refusals.h2cUpgrade === 400,
        `refusals ${JSON.stringify(refusals)}`
      );
      check(tunnel.attempts() === before, "a refused request opened a stream");
      result.refusals = refusals;
    }

    // POST body forwarding (same-origin write).
    {
      const browser = await RawBrowser.open(bound.port, cert);
      browser.socket.write(
        `POST /echo-body HTTP/1.1\r\nHost: ${hostHeader}\r\nCookie: ${SESSION}\r\nOrigin: ${proxyOrigin}\r\n` +
          `Sec-Fetch-Site: same-origin\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n`
      );
      const res = await browser.response();
      check(
        res.status === 200 && res.body.toString() === "hello world",
        "chunked POST body"
      );
      browser.close();
      result.chunkedPost = true;
    }

    // 2. WebSocket 101 over TLS with 20ms async auth, subprotocols, coalesced heads.
    {
      const authBefore = authCalls;
      const browser = await RawBrowser.open(bound.port, cert);
      const key = randomBytes(16).toString("base64");
      // Handshake head + first client frame leave in a single write.
      browser.socket.write(
        Buffer.concat([
          Buffer.from(
            `GET /hmr?token=abc HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
              `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Protocol: vite-hmr, vite-ping\r\n` +
              `Origin: ${proxyOrigin}\r\nSec-Fetch-Site: same-origin\r\nSec-Fetch-Mode: websocket\r\nCookie: ${SESSION}\r\n\r\n`
          ),
          wsFrame(JSON.stringify({ type: "hello-from-browser" })),
        ])
      );
      const started = Date.now();
      const head = await browser.head();
      const latency = Date.now() - started;
      check(head.status === 101, `upgrade status ${head.status}: ${head.raw}`);
      check(
        latency >= AUTH_DELAY_MS - 2,
        `101 arrived before auth delay (${latency}ms)`
      );
      const expectedAccept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      check(
        head.headers.get("sec-websocket-accept")?.[0] === expectedAccept,
        "accept mismatch"
      );
      check(
        head.headers.get("sec-websocket-protocol")?.[0] === "vite-hmr",
        "subprotocol not negotiated"
      );
      check(!head.headers.has("set-cookie"), "Set-Cookie on 101");
      check(
        head.headers.get("x-upstream-host")?.[0] === `127.0.0.1:${decoy.port}`,
        "WS Host not rewritten"
      );
      check(
        head.headers.get("x-upstream-origin")?.[0] ===
          `http://127.0.0.1:${decoy.port}`,
        "WS Origin not rewritten"
      );
      check(
        head.headers.get("x-upstream-cookie")?.[0] === "none",
        "WS cookie forwarded"
      );
      const frames: string[] = [];
      await browser.until(
        () => {
          frames.push(...readWsFrames(browser));
          return frames.length >= 2;
        },
        5_000,
        "initial frames"
      );
      check(
        JSON.parse(frames[0]).type === "connected",
        "upstream coalesced head frame lost"
      );
      check(
        JSON.parse(frames[1]).data.includes("hello-from-browser"),
        "browser coalesced head frame lost"
      );
      for (let i = 0; i < 3; i++) {
        browser.socket.write(
          wsFrame(JSON.stringify({ type: "update", path: `/src/app${i}.tsx` }))
        );
        await browser.until(
          () => {
            frames.push(...readWsFrames(browser));
            return frames.length >= 3 + i;
          },
          5_000,
          "hmr echo"
        );
      }
      const stats = await upstreamStats();
      check(
        stats.ws.headBytes > 0 ||
          stats.ws.received[0]?.includes("hello-from-browser"),
        "browser head not delivered"
      );
      check(client.stats().ws === 1, "ws quota accounting");
      browser.close();
      await sleep(50);
      check(client.stats().ws === 0, "ws slot not released on close");

      // Refusals: missing session (401) and foreign Origin (403), after async auth.
      const refuse = async (extra: string) => {
        const b = await RawBrowser.open(bound.port, cert);
        b.socket.write(
          `GET /hmr HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
            `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Protocol: vite-hmr\r\n${extra}\r\n`
        );
        const res = await b.response();
        b.close();
        return res.status;
      };
      const noSession = await refuse(
        `Origin: ${proxyOrigin}\r\nSec-Fetch-Site: same-origin\r\n`
      );
      const foreignOrigin = await refuse(
        `Origin: https://evil.example\r\nSec-Fetch-Site: cross-site\r\nCookie: ${SESSION}\r\n`
      );
      check(
        noSession === 401 && foreignOrigin === 403,
        `ws refusals ${noSession} ${foreignOrigin}`
      );
      result.webSocket = {
        status: 101,
        subprotocol: "vite-hmr",
        authDelayMs: AUTH_DELAY_MS,
        handshakeLatencyMs: latency,
        upstreamCoalescedFrame: true,
        browserCoalescedFrame: true,
        hmrRoundTrips: 3,
        refusals: { noSession, foreignOrigin },
        authCalls: authCalls - authBefore,
      };
    }

    // 3. SSE with a slow consumer: backpressure reaches the upstream writer.
    {
      const total = 48 * 1024 * 1024;
      const browser = await RawBrowser.open(bound.port, cert);
      const connectsBefore = client.stats().connects;
      browser.socket.write(
        `GET /sse?bytes=${total} HTTP/1.1\r\nHost: ${hostHeader}\r\nAccept: text/event-stream\r\nCookie: ${SESSION}\r\n` +
          `Sec-Fetch-Site: same-origin\r\nSec-Fetch-Mode: cors\r\nSec-Fetch-Dest: empty\r\n\r\n`
      );
      const head = await browser.head();
      check(
        head.status === 200 &&
          head.headers.get("transfer-encoding")?.[0] === "chunked",
        "sse head"
      );
      check(
        head.headers.get("content-type")?.[0] === "text/event-stream",
        "sse content-type"
      );
      // Stop reading (slow consumer) and let buffers fill.
      browser.socket.pause();
      await sleep(1_000);
      const stalled = (await upstreamStats()).sse;
      check(
        client.stats().sse === 1,
        `sse quota ${JSON.stringify(client.stats())}`
      );
      // Control traffic still flows while the event stream is stalled.
      const side = await RawBrowser.open(bound.port, cert);
      side.socket.write(
        `GET /hello?side=1 HTTP/1.1\r\nHost: ${hostHeader}\r\nCookie: ${SESSION}\r\nSec-Fetch-Site: same-origin\r\n\r\n`
      );
      const sideRes = await side.response();
      side.close();
      check(sideRes.status === 200, "request starved while SSE stalled");
      check(
        !stalled.done && stalled.written < total,
        `no backpressure: ${JSON.stringify(stalled)}`
      );
      check(stalled.drainWaits > 0, "upstream never saw write backpressure");
      // Resume and verify every event arrives in order.
      browser.socket.resume();
      let decoded = Buffer.alloc(0);
      let lastSeq = -1;
      let events = 0;
      let bodyBytes = 0;
      let done = false;
      while (!done) {
        await browser.until(
          () => browser.buffer.includes("\r\n"),
          15_000,
          "sse chunk"
        );
        const lineEnd = browser.buffer.indexOf("\r\n");
        const size = parseInt(
          browser.buffer.subarray(0, lineEnd).toString(),
          16
        );
        await browser.until(
          () => browser.buffer.length >= lineEnd + 2 + size + 2,
          15_000,
          "sse data"
        );
        browser.take(lineEnd + 2);
        const data = browser.take(size + 2).subarray(0, size);
        if (size === 0) done = true;
        bodyBytes += size;
        decoded = Buffer.concat([decoded, data]);
        let sep: number;
        while ((sep = decoded.indexOf("\n\n")) >= 0) {
          const event = decoded.subarray(0, sep).toString();
          decoded = decoded.subarray(sep + 2);
          const seq = Number(/^id: (\d+)/.exec(event)?.[1]);
          check(
            seq === lastSeq + 1,
            `event out of order ${seq} after ${lastSeq}`
          );
          lastSeq = seq;
          events++;
        }
      }
      const finished = (await upstreamStats()).sse;
      check(
        finished.done && bodyBytes === finished.written && bodyBytes >= total,
        `sse bytes ${bodyBytes} != ${finished.written}`
      );
      browser.close();
      await sleep(50);
      check(client.stats().sse === 0, "sse stream was pooled or leaked");
      result.sse = {
        totalBytes: bodyBytes,
        events,
        upstreamWrittenWhileStalled: stalled.written,
        upstreamDrainWaits: stalled.drainWaits,
        controlRequestWhileStalled: sideRes.status,
        streamsOpened: client.stats().connects - connectsBefore,
      };
    }

    // Plain-HTTP listener (direct HTTP dev stacks): keep-alive through the same client.
    {
      const plainClient = new StreamHttpClient({
        connectStream: tunnel.connect,
      });
      cleanups.push(() => plainClient.close());
      const plain = makeListener(false, plainClient);
      const { port } = await plain.listen();
      const browser = await RawBrowser.open(port, null);
      const send = (n: number) =>
        browser.socket.write(
          `GET /hello?plain=${n} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${SESSION}\r\n\r\n`
        );
      send(1);
      const one = await browser.response();
      send(2);
      const two = await browser.response();
      check(
        one.status === 200 &&
          two.status === 200 &&
          plainClient.stats().connects === 1,
        "plain http keep-alive"
      );
      browser.close();
      result.plainHttpKeepAlive = true;
    }

    // 4. Refused / failing tunnels: 502, and still zero direct connections.
    {
      const refusedClient = new StreamHttpClient({
        connectStream: tunnel.connect,
      });
      cleanups.push(() => refusedClient.close());
      const refused = makeListener(true, refusedClient);
      const { port } = await refused.listen();
      const host = `127.0.0.1:${port}`;
      const origin = `https://${host}`;
      const statuses: Record<string, number> = {};
      const attemptsBefore = tunnel.attempts();
      for (const tunnelMode of ["refuse", "fail"] as const) {
        mode = tunnelMode;
        for (const [label, request] of [
          [
            "http",
            `GET /hello HTTP/1.1\r\nHost: ${host}\r\nCookie: ${SESSION}\r\n\r\n`,
          ],
          [
            "sse",
            `GET /sse?bytes=10 HTTP/1.1\r\nHost: ${host}\r\nAccept: text/event-stream\r\nCookie: ${SESSION}\r\n\r\n`,
          ],
          [
            "ws",
            `GET /hmr HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n` +
              `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Protocol: vite-hmr\r\nOrigin: ${origin}\r\nCookie: ${SESSION}\r\n\r\n`,
          ],
        ] as const) {
          const browser = await RawBrowser.open(port, cert);
          browser.socket.write(request);
          const res = await browser.response();
          browser.close();
          statuses[`${tunnelMode}:${label}`] = res.status;
        }
      }
      mode = "ok";
      check(
        Object.values(statuses).every((s) => s === 502),
        `tunnel failure statuses ${JSON.stringify(statuses)}`
      );
      check(
        tunnel.attempts() - attemptsBefore === 6,
        "every refused request asked the tunnel exactly once"
      );
      await sleep(100);
      check(
        decoy.hits() === 0,
        `decoy received ${decoy.hits()} direct connections`
      );
      result.refusedTunnel = {
        statuses,
        tunnelAttempts: tunnel.attempts() - attemptsBefore,
        decoyConnections: decoy.hits(),
      };
    }

    // Tombstone: 410 + Clear-Site-Data (never cookies).
    {
      listener.setTombstone(true);
      const browser = await RawBrowser.open(bound.port, cert);
      browser.socket.write(`GET / HTTP/1.1\r\nHost: ${hostHeader}\r\n\r\n`);
      const res = await browser.response();
      browser.close();
      const csd = res.headers.get("clear-site-data")?.[0];
      check(
        res.status === 410 && csd === '"cache", "storage"',
        `tombstone ${res.status} ${csd}`
      );
      result.tombstone = { status: res.status, clearSiteData: csd };
    }

    // Clean drain: listener close leaves nothing behind.
    await listener.close();
    check(listener.connectionCount === 0, "listener sockets left after close");
    result.decoyConnections = decoy.hits();
    check(decoy.hits() === 0, "decoy was dialed");
    result.ok = true;
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        // best effort
      }
    }
  }
  return result;
}

main().then(
  (result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(0);
  },
  (error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : error}\n`);
    process.exit(1);
  }
);
