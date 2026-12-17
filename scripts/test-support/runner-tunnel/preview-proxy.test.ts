/*
 * The managed-preview proxy end to end over the real tunnel: a browser-facing
 * TLS listener (`PreviewProxyManager`) forwards through
 * `runnerDirectory(...).connectPort` to the built-in runner's real
 * `PortService` on its Unix socket (the local carrier), which verifies with
 * the platform's real socket ownership that the target listener belongs to
 * the session, then splices to a loopback HTTP/1.1 + WebSocket dev server
 * running as a separate Node process.
 *
 * Checks keep-alive, a vite-hmr WebSocket round trip, that no browser cookie
 * reaches the app, that the listener's lease is pinned, that another
 * session's preview is refused by the runner, and that logging out cuts
 * live access, WebSockets included.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { fastifyCookie } from "@fastify/cookie";
import type { Pool } from "pg";
import {
  runnerIdFromWire,
  sessionToWire,
  type RunnerDescription,
} from "../../../packages/runner-protocol/src/contract/index.js";
import { LocalRunnerSession } from "../../../packages/runner-client/src/session/local-runner.js";
import { PORT_FRAME_VERSION } from "../../../packages/runner-client/src/transport/port-stream.js";
import { serveSocket } from "../../../packages/runner/src/local/socket-server.js";
import { PortService } from "../../../packages/runner/src/core/ports/service.js";
import { platformPortOwnership } from "../../../packages/runner/src/core/ports/ownership.js";
import { runnerDirectory } from "../../../packages/runner-host/src/runners/directory.js";
import { runnerIdentities } from "../../../packages/runner-host/src/runners/identity.js";
import { deleteSession } from "../../../apps/server/src/auth.js";
import { PreviewProxyManager } from "../../../apps/server/src/previews/proxy-manager.js";
import { PreviewSessionAuth } from "../../../apps/server/src/previews/session-auth.js";
import type {
  PortQuarantineStore,
  PreviewLeaseStore,
  PreviewRecord,
} from "../../../apps/server/src/previews/store.js";

const RUNNER = "rnr_local";
const AGENT = "agt_preview_owner";
const STRANGER = "agt_preview_stranger";
const COOKIE = "dispatch_session";
const SECRET = randomBytes(32).toString("hex");
const fixture = fileURLToPath(
  new URL(
    "../preview-transport/fixtures/upstream-dev-server.mjs",
    import.meta.url
  )
);

const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const supported =
  hasOpenssl && (process.platform === "linux" || process.platform === "darwin");

/** The pool the logout path writes to; only its DELETE is observed. */
const sessionsPool = {
  query: async () => ({ rows: [], rowCount: 0 }),
} as unknown as Pool;

const description: RunnerDescription = {
  runnerId: runnerIdFromWire(RUNNER),
  displayName: "Built-in",
  builtIn: true,
  build: { version: "test" },
  protocol: 1,
  engines: [],
  capabilities: { previewTunnel: { version: PORT_FRAME_VERSION } },
};

function memoryLeases() {
  const records = new Map<string, PreviewRecord>();
  const store: PreviewLeaseStore = {
    async get(id) {
      const record = records.get(id);
      return record ? { ...record } : null;
    },
    async pinLease(id, lease) {
      const record = records.get(id);
      if (!record || record.status !== "open") return null;
      record.lease ??= lease;
      return record.lease;
    },
  };
  const add = (id: string, agentId: string, port: number) =>
    records.set(id, {
      id,
      agentId,
      runnerId: RUNNER,
      runnerLabel: null,
      host: "127.0.0.1",
      port,
      path: "/",
      title: id,
      status: "open",
      lease: null,
      postRequestId: null,
      postedBlockId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      closedAt: null,
    });
  return { store, records, add };
}

const ports: PortQuarantineStore = {
  claimPort: async () => true,
  releasePort: async () => {},
  prune: async () => {},
  reconcileOrphans: async () => 0,
};

type Stats = {
  connections: number;
  requests: number;
  ws: { upgrades: number; received: string[] };
  seen: Array<{ url: string; cookie: string | null }>;
};

describe.skipIf(!supported)("managed preview over the local carrier", () => {
  let dir = "";
  let cert = "";
  let upstream: ChildProcess;
  let bystander: ChildProcess;
  let upstreamPort = 0;
  let served: { close(): void };
  let session: LocalRunnerSession;
  let auth: PreviewSessionAuth;
  let manager: PreviewProxyManager;
  const leases = memoryLeases();
  /** Sessions the proxy asked the runner to connect for. */
  const dialed: string[] = [];
  const live = new Set<string>();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "preview-proxy-tunnel-"));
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
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=preview-proxy",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
      ],
      { stdio: "ignore" }
    );
    cert = readFileSync(join(dir, "cert.pem"), "utf8");
    const key = readFileSync(join(dir, "key.pem"), "utf8");

    // The dev server is its own process: the runner's ownership check walks
    // from the listening socket's process up to the session's roots.
    upstream = spawn(process.execPath, [fixture], {
      env: { ...process.env, DECOY_PORT: "1" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], {
      stdio: "ignore",
    });
    upstreamPort = await new Promise<number>((resolve, reject) => {
      let buffered = "";
      upstream.stdout!.on("data", (chunk) => {
        buffered += chunk;
        const line = buffered.split("\n")[0];
        if (buffered.includes("\n")) resolve(JSON.parse(line!).port);
      });
      upstream.once("exit", (code) =>
        reject(new Error(`upstream exited ${code}`))
      );
    });

    await runnerIdentities.load({
      query: async () => ({
        rows: [
          {
            id: RUNNER,
            name: "Built-in",
            built_in: true,
            revoked_at: null,
            default_runner_id: RUNNER,
          },
        ],
      }),
    } as never);

    const socketPath = join(dir, "runner.sock");
    const nonce = randomUUID();
    const service = new PortService({
      ownership: platformPortOwnership(),
      sessionProcesses: async (handle) => {
        const id = sessionToWire(handle);
        if (id === AGENT) return { roots: [upstream.pid!] };
        // Another live session, whose process tree does not hold the target.
        if (id === STRANGER) return { roots: [bystander.pid!] };
        return null;
      },
      deniedPorts: () => [],
    });
    served = await serveSocket(
      socketPath,
      nonce,
      { calls: { "runner.describe": () => description, ...service.calls } },
      undefined,
      undefined,
      undefined,
      (socket, token, initial) => service.acceptLocal(socket, token, initial)
    );
    session = new LocalRunnerSession({ description });
    session.setEndpoint({ socket: socketPath, nonce });
    await session.call(
      "runner.describe",
      {},
      { wait: true, signal: AbortSignal.timeout(5_000) }
    );

    auth = new PreviewSessionAuth({
      pool: sessionsPool,
      sessionCookie: COOKIE,
      cookieSecret: SECRET,
      devStack: false,
      passwordSet: async () => true,
      validate: async (token) =>
        live.has(token) ? { expiresAt: new Date(Date.now() + 60_000) } : null,
    });
    const directory = runnerDirectory({
      child: () => session as never,
      internalPorts: () => manager.activePorts(),
    });
    manager = new PreviewProxyManager({
      leases: leases.store,
      ports,
      connector: {
        connectPort: (runnerId, input, signal) => {
          dialed.push(input.sessionId);
          return directory.connectPort(runnerId, input, signal);
        },
      },
      auth,
      tls: { cert, key },
      listenHosts: ["127.0.0.1"],
      allowedHostnames: () => ["127.0.0.1", "localhost"],
      recheckIntervalMs: 60_000,
    });
  }, 30_000);

  afterAll(async () => {
    await manager?.shutdown();
    auth?.dispose();
    session?.close?.();
    served?.close();
    upstream?.kill("SIGTERM");
    bystander?.kill("SIGTERM");
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const login = () => {
    const token = randomUUID();
    live.add(token);
    return {
      token,
      cookie: `${COOKIE}=${fastifyCookie.sign(token, SECRET)}; theme=dark`,
    };
  };

  async function wake(id: string, agentId: string) {
    leases.add(id, agentId, upstreamPort);
    return (
      await manager.ensure({
        id,
        agentId,
        runnerId: RUNNER,
        host: "127.0.0.1",
        port: upstreamPort,
      })
    ).port;
  }

  function get(
    port: number,
    path: string,
    cookie: string | null,
    agent?: https.Agent
  ) {
    return new Promise<{
      status: number;
      headers: Record<string, unknown>;
      body: string;
      reused: boolean;
    }>((resolve, reject) => {
      const req = https.get(
        {
          hostname: "127.0.0.1",
          port,
          path,
          ca: cert,
          agent,
          headers: cookie ? { cookie } : {},
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (body += chunk));
          res.once("end", () =>
            resolve({
              status: res.statusCode!,
              headers: res.headers,
              body,
              reused: req.reusedSocket,
            })
          );
        }
      );
      req.once("error", reject);
    });
  }

  const stats = async (): Promise<Stats> => {
    const direct = await fetch(`http://127.0.0.1:${upstreamPort}/__stats`);
    return (await direct.json()) as Stats;
  };

  it("keeps the browser connection alive, pins the lease and forwards no cookie", async () => {
    const port = await wake("prv_tunnel_http1", AGENT);
    const { cookie } = login();
    const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const first = await get(port, "/hello?n=1", cookie, agent);
      const second = await get(port, "/hello?n=2", cookie, agent);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.reused).toBe(true);
      for (const reply of [first, second]) {
        const body = JSON.parse(reply.body);
        expect(body.cookie).toBeNull();
        expect(body.host).toBe(`127.0.0.1:${upstreamPort}`);
        expect(reply.headers["set-cookie"]).toBeUndefined();
        expect(reply.headers["cache-control"]).toBe("no-store");
      }
      expect(JSON.parse(second.body).url).toBe("/hello?n=2");
    } finally {
      agent.destroy();
    }
    // The runner reported the dev server's own process as the listener.
    expect(leases.records.get("prv_tunnel_http1")!.lease?.pid).toBe(
      upstream.pid
    );
    const seen = (await stats()).seen.filter((s) => s.url.startsWith("/hello"));
    expect(seen).toHaveLength(2);
    expect(seen.every((s) => s.cookie === null)).toBe(true);
  });

  it("refuses requests without a browser session before reaching the app", async () => {
    const port = await wake("prv_tunnel_anon1", AGENT);
    const before = (await stats()).requests;
    const anonymous = await get(port, "/hello", null);
    expect(anonymous.status).toBe(401);
    const forged = await get(port, "/hello", `${COOKIE}=forged.value`);
    expect(forged.status).toBe(401);
    // Only the stats reads themselves reached the app.
    expect((await stats()).requests).toBe(before + 1);
  });

  it("is refused by the runner when the session does not own the port", async () => {
    const port = await wake("prv_tunnel_other", STRANGER);
    const { cookie } = login();
    const before = (await stats()).requests;
    const asked = dialed.filter((id) => id === STRANGER).length;
    const reply = await get(port, "/hello", cookie);
    // The runner's refusal, not an earlier auth or host gate.
    expect(reply.status).toBe(502);
    expect(dialed.filter((id) => id === STRANGER).length).toBeGreaterThan(
      asked
    );
    expect((await stats()).requests).toBe(before + 1);
    expect(leases.records.get("prv_tunnel_other")!.lease).toBeNull();
  });

  it("carries vite-hmr WebSocket frames both ways without cookies", async () => {
    const port = await wake("prv_tunnel_ws001", AGENT);
    const { cookie } = login();
    const ws = await openSocket(port, cookie);
    try {
      expect(ws.head).toMatch(/^HTTP\/1\.1 101/);
      expect(ws.head.toLowerCase()).toContain("x-upstream-cookie: none");
      expect(ws.head.toLowerCase()).not.toContain("set-cookie");
      expect(JSON.parse(await ws.next())).toEqual({ type: "connected" });
      ws.send("update:/src/main.ts");
      expect(JSON.parse(await ws.next())).toEqual({
        type: "echo",
        data: "update:/src/main.ts",
      });
    } finally {
      ws.socket.destroy();
    }
    expect((await stats()).ws.received).toContain("update:/src/main.ts");
  });

  it("cuts live WebSockets and later requests when the browser logs out", async () => {
    const port = await wake("prv_tunnel_lgout", AGENT);
    const { token, cookie } = login();
    const other = login();
    const ws = await openSocket(port, cookie);
    const bystander = await openSocket(port, other.cookie);
    expect(JSON.parse(await ws.next())).toEqual({ type: "connected" });
    expect(JSON.parse(await bystander.next())).toEqual({ type: "connected" });
    const closed = new Promise<void>((resolve) =>
      ws.socket.once("close", () => resolve())
    );

    live.delete(token);
    await deleteSession(sessionsPool, token);
    await closed;

    expect((await get(port, "/hello", cookie)).status).toBe(401);
    // Another browser session on the same preview is untouched.
    bystander.send("still-here");
    expect(JSON.parse(await bystander.next())).toEqual({
      type: "echo",
      data: "still-here",
    });
    expect((await get(port, "/hello", other.cookie)).status).toBe(200);
    bystander.socket.destroy();
  });
});

/** A minimal masked-client WebSocket over TLS. */
async function openSocket(port: number, cookie: string) {
  // Trust is not under test here (the HTTP case pins the CA).
  const socket: TLSSocket = tlsConnect({
    host: "127.0.0.1",
    port,
    servername: "localhost",
    rejectUnauthorized: false,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", resolve);
    socket.once("error", reject);
  });
  socket.on("error", () => {});
  socket.write(
    "GET /hmr HTTP/1.1\r\n" +
      `Host: 127.0.0.1:${port}\r\n` +
      "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n` +
      "Sec-WebSocket-Version: 13\r\n" +
      "Sec-WebSocket-Protocol: vite-hmr\r\n" +
      `Origin: https://127.0.0.1:${port}\r\n` +
      `Cookie: ${cookie}\r\n\r\n`
  );
  let buffer = Buffer.alloc(0);
  const texts: string[] = [];
  const waiters: Array<(text: string) => void> = [];
  let head = "";
  let headDone!: () => void;
  const headed = new Promise<void>((resolve) => (headDone = resolve));
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!head) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      head = buffer.subarray(0, end).toString();
      buffer = buffer.subarray(end + 4);
      headDone();
    }
    for (;;) {
      if (buffer.length < 2) return;
      let length = buffer[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      }
      if (buffer.length < offset + length) return;
      const text = buffer.subarray(offset, offset + length).toString();
      buffer = buffer.subarray(offset + length);
      const waiter = waiters.shift();
      if (waiter) waiter(text);
      else texts.push(text);
    }
  });
  await Promise.race([
    headed,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("no upgrade response")), 10_000)
    ),
  ]);
  return {
    socket,
    head,
    next: () =>
      new Promise<string>((resolve, reject) => {
        const queued = texts.shift();
        if (queued !== undefined) return resolve(queued);
        waiters.push(resolve);
        socket.once("close", () => reject(new Error("socket closed")));
      }),
    send(text: string) {
      const payload = Buffer.from(text);
      const mask = randomBytes(4);
      const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
      socket.write(
        Buffer.concat([
          Buffer.from([0x81, 0x80 | payload.length]),
          mask,
          masked,
        ])
      );
    },
  };
}
