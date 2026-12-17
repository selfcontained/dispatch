import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import {
  PreviewProxyError,
  PreviewProxyManager,
  type PreviewPortConnector,
  type PreviewProxyAuth,
  type ProxyPreview,
} from "../../src/previews/proxy-manager.js";
import type {
  PortQuarantineStore,
  PreviewLease,
  PreviewLeaseStore,
  PreviewRecord,
} from "../../src/previews/store.js";
import { StreamHttpError } from "../../src/previews/stream-http-client.js";

const LEASE: PreviewLease = { pid: 4242, startTime: "100" };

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

function memoryLeases(initial: Partial<PreviewRecord> = {}) {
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
      lease: null,
      postRequestId: null,
      postedBlockId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      closedAt: null,
      ...initial,
      ...extra,
    });
  let pinOverride: PreviewLease | null = null;
  const store: PreviewLeaseStore = {
    async get(id) {
      const record = records.get(id);
      return record ? { ...record } : null;
    },
    async pinLease(id, lease) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const record = records.get(id);
      if (!record || record.status !== "open") return null;
      if (!record.lease) record.lease = pinOverride ?? lease;
      return record.lease;
    },
  };
  return {
    store,
    add,
    records,
    pinAs: (lease: PreviewLease) => {
      pinOverride = lease;
    },
  };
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

/** Stand-in tunnel: dials the real upstream and reports a fixed lease. */
function fakeConnector(lease: PreviewLease = LEASE) {
  const calls: Array<{ expected: PreviewLease | null | undefined }> = [];
  const connector: PreviewPortConnector = {
    async connectPort(_runnerId, input) {
      calls.push({ expected: input.expectedLease });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const socket = net.connect(input.port, input.host);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      return { stream: socket as Duplex, lease };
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
    leases?: ReturnType<typeof memoryLeases>;
    ports?: ReturnType<typeof memoryPorts>;
    connector?: PreviewPortConnector;
    maxListeners?: number;
    maxRunnerStreams?: number;
    tombstoneMs?: number;
    recheckIntervalMs?: number;
    allowedHostnames?: () => readonly string[];
  } = {}
) {
  const leases = options.leases ?? memoryLeases();
  const ports = options.ports ?? memoryPorts();
  const connector = options.connector ?? fakeConnector().connector;
  const auth = fakeAuth();
  const manager = new PreviewProxyManager({
    leases: leases.store,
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
  return { manager, leases, ports, auth };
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

  it("pins the first lease once across concurrent first dials", async () => {
    const leases = memoryLeases();
    leases.add("prv_pinning");
    const tunnel = fakeConnector();
    const { manager } = make({ leases, connector: tunnel.connector });
    const connections = await Promise.all(
      Array.from({ length: 5 }, () => manager.dial(preview("prv_pinning")))
    );
    // One unpinned dial; the rest waited on the gate and required its lease.
    expect(tunnel.calls.filter((c) => !c.expected)).toHaveLength(1);
    expect(tunnel.calls.filter((c) => c.expected)).toHaveLength(4);
    expect(
      tunnel.calls.every((c) => !c.expected || c.expected.pid === 4242)
    ).toBe(true);
    expect(leases.records.get("prv_pinning")?.lease).toEqual(LEASE);
    for (const c of connections) c.stream.destroy();
  });

  it("destroys the stream when another lease was pinned or the preview closed", async () => {
    const leases = memoryLeases();
    leases.add("prv_raced");
    leases.pinAs({ pid: 1, startTime: "other" });
    const { manager } = make({ leases });
    await expect(manager.dial(preview("prv_raced"))).rejects.toMatchObject({
      reason: "blocked",
    });
    leases.add("prv_closed", { status: "closed" });
    const tunnel = fakeConnector();
    const second = make({ leases, connector: tunnel.connector });
    await expect(
      second.manager.dial(preview("prv_closed"))
    ).rejects.toBeInstanceOf(PreviewProxyError);
    expect(tunnel.calls).toHaveLength(0);
  });

  it("skips quarantined ports and records the port before serving", async () => {
    const leases = memoryLeases();
    leases.add("prv_ports");
    const ports = memoryPorts();
    ports.refuse(2);
    const { manager } = make({ leases, ports });
    const { port } = await manager.ensure(preview("prv_ports"));
    expect(ports.claims).toHaveLength(3);
    expect(ports.quarantined.has(port)).toBe(false);
    expect(ports.active.has(port)).toBe(true);
    expect(manager.activePorts()).toEqual([port]);
    // Concurrent wakes share one listener.
    const again = await Promise.all([
      manager.ensure(preview("prv_ports")),
      manager.ensure(preview("prv_ports")),
    ]);
    expect(again.map((r) => r.port)).toEqual([port, port]);
    await manager.close("prv_ports");
    expect(ports.released).toEqual([port]);
    expect(manager.activePorts()).toEqual([]);
  });

  it("shares one bind across concurrent cold wakes", async () => {
    const leases = memoryLeases();
    leases.add("prv_cold");
    const ports = memoryPorts();
    const { manager } = make({ leases, ports });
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
    const leases = memoryLeases();
    // Closed in the store (e.g. during the wake's probe) before ensure ran.
    leases.add("prv_closed_early", { status: "closed" });
    const ports = memoryPorts();
    const { manager } = make({ leases, ports });
    await expect(
      manager.ensure(preview("prv_closed_early"))
    ).rejects.toMatchObject({ reason: "closed" });
    expect(manager.activePorts()).toEqual([]);
    expect(ports.active.size).toBe(0);
  });

  it("serves authenticated requests, strips cookies both ways, and keeps connections alive", async () => {
    const leases = memoryLeases();
    leases.add("prv_http");
    const tunnel = fakeConnector();
    const { manager } = make({ leases, connector: tunnel.connector });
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
    const leases = memoryLeases();
    leases.add("prv_cut");
    const { manager, auth } = make({ leases });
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
    const leases = memoryLeases();
    leases.add("prv_recheck");
    const { manager, auth } = make({ leases, recheckIntervalMs: 20 });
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
    const leases = memoryLeases();
    leases.add("prv_tomb");
    const ports = memoryPorts();
    const { manager } = make({ leases, ports, tombstoneMs: 150 });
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
    const leases = memoryLeases();
    for (const id of ["prv_one", "prv_two", "prv_three"]) leases.add(id);
    const ports = memoryPorts();
    const { manager } = make({ leases, ports, maxListeners: 2 });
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
    const leases = memoryLeases({ lease: LEASE });
    leases.add("prv_cap");
    const { manager } = make({ leases, maxRunnerStreams: 1 });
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
