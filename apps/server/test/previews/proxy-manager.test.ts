import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import {
  PreviewProxyError,
  PreviewProxyManager,
  wakeFailureOf,
  type PreviewPortConnector,
  type PreviewProxyAuth,
  type ProxyPreview,
} from "../../src/previews/proxy-manager.js";
import type {
  PortQuarantineStore,
  PreviewRecord,
  PreviewRecordStore,
} from "../../src/previews/store.js";
import { StreamHttpError } from "../../src/previews/stream-http-client.js";

let upstream: http.Server;
let upstreamPort: number;

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Set-Cookie", "upstream=1");
    res.end(JSON.stringify({ url: req.url, headers: req.headers }));
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", resolve)
  );
  upstreamPort = (upstream.address() as net.AddressInfo).port;
});

afterAll(async () => {
  await new Promise((resolve) => upstream.close(resolve));
});

function memoryPreviews(initial: Partial<PreviewRecord> = {}) {
  const records = new Map<string, PreviewRecord>();
  const add = (id: string, extra: Partial<PreviewRecord> = {}) =>
    records.set(id, {
      id,
      agentId: "agt_a",
      runnerId: "rnr_local",
      runnerLabel: null,
      host: "127.0.0.1",
      port: upstreamPort,
      path: "/",
      title: id,
      status: "open",
      postRequestId: null,
      postedBlockId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      closedAt: null,
      ...initial,
      ...extra,
    });
  const store: PreviewRecordStore = {
    async get(id) {
      const record = records.get(id);
      return record ? { ...record } : null;
    },
  };
  return { store, add, records };
}

function memoryPorts(quarantined: Set<number> = new Set()) {
  const active = new Set<number>();
  const released: number[] = [];
  const claims: number[] = [];
  let refuseNext = 0;
  const store: PortQuarantineStore = {
    async claimPort(port) {
      claims.push(port);
      if (refuseNext > 0) {
        refuseNext--;
        quarantined.add(port);
        return false;
      }
      if (quarantined.has(port) || active.has(port)) return false;
      active.add(port);
      return true;
    },
    async releasePort(port) {
      active.delete(port);
      quarantined.add(port);
      released.push(port);
    },
    async prune() {},
    async reconcileOrphans() {
      return 0;
    },
  };
  return {
    store,
    active,
    released,
    claims,
    quarantined,
    refuse: (count: number) => {
      refuseNext = count;
    },
  };
}

/** Stand-in tunnel: dials the real upstream. */
function fakeConnector() {
  const calls: Array<{ host: string; port: number }> = [];
  const connector: PreviewPortConnector = {
    async connectPort(_runnerId, input) {
      calls.push({ host: input.host, port: input.port });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const socket = net.connect(input.port, input.host);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      return { stream: socket as Duplex };
    },
  };
  return { connector, calls };
}

function fakeAuth() {
  const listeners = new Set<(tag: string | null) => void>();
  const valid = new Set(["session:good"]);
  const auth: PreviewProxyAuth = {
    async authenticate(headers) {
      const cookie = [headers.cookie ?? []].flat().join("; ");
      return cookie.includes("s=good")
        ? { ok: true, kind: "session", tag: "session:good" }
        : { ok: false, status: 401, code: "session_required" };
    },
    async isTagValid(tag) {
      return valid.has(tag);
    },
    onInvalidate(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    auth,
    valid,
    invalidate: (tag: string | null) => {
      for (const listener of listeners) listener(tag);
    },
  };
}

const managers: PreviewProxyManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.shutdown()));
});

function make(
  options: {
    previews?: ReturnType<typeof memoryPreviews>;
    ports?: ReturnType<typeof memoryPorts>;
    connector?: PreviewPortConnector;
    maxListeners?: number;
    maxRunnerStreams?: number;
    tombstoneMs?: number;
    recheckIntervalMs?: number;
    allowedHostnames?: () => readonly string[];
  } = {}
) {
  const previews = options.previews ?? memoryPreviews();
  const ports = options.ports ?? memoryPorts();
  const connector = options.connector ?? fakeConnector().connector;
  const auth = fakeAuth();
  const manager = new PreviewProxyManager({
    previews: previews.store,
    ports: ports.store,
    connector,
    auth: auth.auth,
    tls: null,
    listenHosts: ["127.0.0.1"],
    allowedHostnames:
      options.allowedHostnames ?? (() => ["127.0.0.1", "localhost"]),
    maxListeners: options.maxListeners,
    maxRunnerStreams: options.maxRunnerStreams,
    tombstoneMs: options.tombstoneMs,
    recheckIntervalMs: options.recheckIntervalMs,
    drainTimeoutMs: 200,
  });
  managers.push(manager);
  return { manager, previews, ports, auth };
}

const preview = (id: string): ProxyPreview => ({
  id,
  agentId: "agt_a",
  runnerId: "rnr_local",
  host: "127.0.0.1",
  port: upstreamPort,
});

function get(
  port: number,
  options: { cookie?: string; agent?: http.Agent; path?: string } = {}
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: options.path ?? "/hello",
        agent: options.agent ?? false,
        headers: options.cookie ? { cookie: options.cookie } : {},
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode!, headers: res.headers, body })
        );
      }
    );
    req.on("error", reject);
    req.end();
  });
}

describe("wakeFailureOf", () => {
  it.each([
    // The runner dialed and nothing answered: the dev server, not the runner.
    ["not_found", "unreachable"],
    ["timeout", "unreachable"],
    ["unavailable", "runner_offline"],
    ["fenced", "runner_offline"],
    ["unsupported", "runner_upgrade_required"],
    ["forbidden", "blocked"],
  ] as const)("maps %s to %s", (code, reason) => {
    expect(wakeFailureOf(new RunnerCallError({ code, message: "x" }))).toBe(
      reason
    );
  });
});

describe("PreviewProxyManager", () => {
  it("reuses the canonical allowed hosts briefly and relearns at once", async () => {
    let builds = 0;
    const { manager } = make({
      allowedHostnames: () => {
        builds++;
        return ["LOCALHOST.", "[::1]"];
      },
    });
    const first = manager.allowedHostnameSet(1_000);
    expect([...first].sort()).toEqual(["[::1]", "localhost"]);
    // Per-request reads within the window reuse the set.
    expect(manager.allowedHostnameSet(3_000)).toBe(first);
    expect(builds).toBe(1);
    manager.allowHostname("dispatch.example");
    expect(manager.allowedHostnameSet(3_000).has("dispatch.example")).toBe(
      true
    );
    expect(builds).toBe(2);
    manager.allowedHostnameSet(9_000);
    expect(builds).toBe(3);
  });

  it("dials every connection straight through, and never a closed preview", async () => {
    const previews = memoryPreviews();
    previews.add("prv_open");
    const tunnel = fakeConnector();
    const { manager } = make({ previews, connector: tunnel.connector });
    const connections = await Promise.all(
      Array.from({ length: 5 }, () => manager.dial(preview("prv_open")))
    );
    expect(tunnel.calls).toHaveLength(5);
    for (const c of connections) c.stream.destroy();
    previews.add("prv_closed", { status: "closed" });
    await expect(manager.dial(preview("prv_closed"))).rejects.toBeInstanceOf(
      PreviewProxyError
    );
    expect(tunnel.calls).toHaveLength(5);
  });

  it("remembers the Dispatch pages that woke a preview, newest last, bounded", async () => {
    const previews = memoryPreviews();
    previews.add("prv_ctrl");
    const { manager } = make({ previews });
    await manager.ensure(preview("prv_ctrl"), {
      controllerOrigin: "https://a.test:6767",
    });
    await manager.ensure(preview("prv_ctrl"), {
      controllerOrigin: "javascript:x",
    });
    await manager.ensure(preview("prv_ctrl"), {
      controllerOrigin: "https://a.test/x",
    });
    await manager.ensure(preview("prv_ctrl"));
    expect(manager.controllerOriginsOf("prv_ctrl")).toEqual([
      "https://a.test:6767",
    ]);
    for (let i = 0; i < 10; i++)
      await manager.ensure(preview("prv_ctrl"), {
        controllerOrigin: `http://10.0.0.${i}:6767`,
      });
    await manager.ensure(preview("prv_ctrl"), {
      controllerOrigin: "http://10.0.0.3:6767",
    });
    const origins = manager.controllerOriginsOf("prv_ctrl");
    expect(origins).toHaveLength(8);
    expect(origins.at(-1)).toBe("http://10.0.0.3:6767");
    expect(origins).not.toContain("https://a.test:6767");
  });

  it("skips quarantined ports and records the port before serving", async () => {
    const previews = memoryPreviews();
    previews.add("prv_ports");
    const ports = memoryPorts();
    ports.refuse(2);
    const { manager } = make({ previews, ports });
    const { port } = await manager.ensure(preview("prv_ports"));
    expect(ports.claims).toHaveLength(3);
    expect(ports.quarantined.has(port)).toBe(false);
    expect(ports.active.has(port)).toBe(true);
    expect(manager.stats().listeners).toBe(1);
    // Concurrent wakes share one listener.
    const again = await Promise.all([
      manager.ensure(preview("prv_ports")),
      manager.ensure(preview("prv_ports")),
    ]);
    expect(again.map((r) => r.port)).toEqual([port, port]);
    await manager.close("prv_ports");
    expect(ports.released).toEqual([port]);
  });

  it("shares one bind across concurrent cold wakes", async () => {
    const previews = memoryPreviews();
    previews.add("prv_cold");
    const ports = memoryPorts();
    const { manager } = make({ previews, ports });
    const results = await Promise.all([
      manager.ensure(preview("prv_cold")),
      manager.ensure(preview("prv_cold")),
      manager.ensure(preview("prv_cold")),
    ]);
    expect(new Set(results.map((r) => r.port)).size).toBe(1);
    expect(ports.claims).toHaveLength(1);
    expect(manager.stats().listeners).toBe(1);
    await manager.close("prv_cold");
    expect(ports.active.size).toBe(0);
  });

  it("never serves a preview that closed before its bind finished", async () => {
    const previews = memoryPreviews();
    // Closed in the store (e.g. during the wake's probe) before ensure ran.
    previews.add("prv_closed_early", { status: "closed" });
    const ports = memoryPorts();
    const { manager } = make({ previews, ports });
    await expect(
      manager.ensure(preview("prv_closed_early"))
    ).rejects.toMatchObject({ reason: "closed" });
    expect(ports.active.size).toBe(0);
  });

  it("serves authenticated requests, strips cookies both ways, and keeps connections alive", async () => {
    const previews = memoryPreviews();
    previews.add("prv_http");
    const tunnel = fakeConnector();
    const { manager } = make({ previews, connector: tunnel.connector });
    const { port } = await manager.ensure(preview("prv_http"));
    expect((await get(port)).status).toBe(401);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const first = await get(port, { cookie: "s=good; other=secret", agent });
      expect(first.status).toBe(200);
      const echoed = JSON.parse(first.body);
      expect(echoed.headers.cookie).toBeUndefined();
      expect(echoed.headers.host).toBe(`127.0.0.1:${upstreamPort}`);
      expect(first.headers["set-cookie"]).toBeUndefined();
      expect(first.headers["cache-control"]).toBe("no-store");
      const second = await get(port, { cookie: "s=good", agent });
      expect(second.status).toBe(200);
      // Keep-alive: both requests rode one tunnel stream.
      expect(tunnel.calls).toHaveLength(1);
    } finally {
      agent.destroy();
    }
  });

  it("cuts connections of an invalidated session at once", async () => {
    const previews = memoryPreviews();
    previews.add("prv_cut");
    const { manager, auth } = make({ previews });
    const { port } = await manager.ensure(preview("prv_cut"));
    const socket = net.connect(port, "127.0.0.1");
    await new Promise((resolve) => socket.once("connect", resolve));
    socket.write(
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: s=good\r\n\r\n`
    );
    await new Promise((resolve) => socket.once("data", resolve));
    const closed = new Promise((resolve) => socket.once("close", resolve));
    auth.invalidate("session:good");
    await closed;
    expect(socket.destroyed).toBe(true);
  });

  it("drops long-lived connections whose session no longer validates", async () => {
    const previews = memoryPreviews();
    previews.add("prv_recheck");
    const { manager, auth } = make({ previews, recheckIntervalMs: 20 });
    const { port } = await manager.ensure(preview("prv_recheck"));
    const socket = net.connect(port, "127.0.0.1");
    await new Promise((resolve) => socket.once("connect", resolve));
    socket.write(
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: s=good\r\n\r\n`
    );
    await new Promise((resolve) => socket.once("data", resolve));
    const closed = new Promise((resolve) => socket.once("close", resolve));
    auth.valid.delete("session:good");
    await closed;
  });

  it("serves a short tombstone after an explicit close, then releases the port", async () => {
    const previews = memoryPreviews();
    previews.add("prv_tomb");
    const ports = memoryPorts();
    const { manager } = make({ previews, ports, tombstoneMs: 150 });
    const { port } = await manager.ensure(preview("prv_tomb"));
    await manager.close("prv_tomb", { tombstone: true });
    const gone = await get(port, { cookie: "s=good" });
    expect(gone.status).toBe(410);
    expect(gone.headers["clear-site-data"]).toBe('"cache", "storage"');
    await expect(manager.ensure(preview("prv_tomb"))).rejects.toMatchObject({
      reason: "closed",
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(ports.released).toEqual([port]);
    await expect(get(port)).rejects.toThrow();
  });

  it("evicts tombstones, then idle listeners, and keeps panes that are open", async () => {
    const previews = memoryPreviews();
    for (const id of ["prv_one", "prv_two", "prv_three"]) previews.add(id);
    const ports = memoryPorts();
    const { manager } = make({ previews, ports, maxListeners: 2 });
    const one = await manager.ensure(preview("prv_one"));
    await manager.ensure(preview("prv_two"));
    // prv_one has an open pane (a live connection).
    const socket = net.connect(one.port, "127.0.0.1");
    await new Promise((resolve) => socket.once("connect", resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await manager.ensure(preview("prv_three"));
    expect(manager.portOf("prv_one")).toBe(one.port);
    expect(manager.portOf("prv_two")).toBeNull();
    // Both remaining panes are busy: refuse rather than cut one.
    const socket3 = net.connect(manager.portOf("prv_three")!, "127.0.0.1");
    await new Promise((resolve) => socket3.once("connect", resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(manager.ensure(preview("prv_two"))).rejects.toMatchObject({
      reason: "proxy_unavailable",
    });
    socket.destroy();
    socket3.destroy();
  });

  it("caps data streams per runner", async () => {
    const previews = memoryPreviews();
    previews.add("prv_cap");
    const { manager } = make({ previews, maxRunnerStreams: 1 });
    const held = await manager.dial(preview("prv_cap"));
    await expect(manager.dial(preview("prv_cap"))).rejects.toBeInstanceOf(
      StreamHttpError
    );
    held.stream.destroy();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const next = await manager.dial(preview("prv_cap"));
    next.stream.destroy();
  });
});
