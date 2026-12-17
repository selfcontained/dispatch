/*
 * One port-stream conformance suite over both carriers, through the
 * controller's own facade (`createPortConnector`): the built-in runner's
 * second Unix connection, and an enrolled runner's outbound WSS carrier on
 * the runner HTTPS listener. Each runner serves the real `PortService` with
 * a scripted socket-ownership seam, so cross-session denial, recycling and
 * listener-swap races are exact, and targets are real loopback listeners.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connect as netConnect,
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import type { Duplex } from "node:stream";
import {
  RunnerCallError,
  runnerIdFromWire,
  sessionToWire,
  type Req,
  type RunnerDescription,
} from "@dispatch/runner-protocol/contract";
import { LocalRunnerSession } from "@dispatch/runner-client/session";
import {
  RUNNER_PORT_TUNNEL_PROTOCOL,
  RUNNER_TUNNEL_PROTOCOL,
} from "@dispatch/runner-protocol/distribution";
import {
  openCallerPortStream,
  portPreface,
  PORT_FRAME_VERSION,
  PORT_WINDOW,
} from "@dispatch/runner-client/transport/port-stream";
import {
  serveOperationSocket,
  serveSocket,
} from "../../runner/src/local/socket-server.js";
import { PortService } from "../../runner/src/core/ports/service.js";
import type {
  PortOwnership,
  ProcessLease,
} from "../../runner/src/core/ports/ownership.js";
import type { ConnectionContext } from "../../runner/src/handlers.js";
import { RemoteRunnerService } from "../../runner-host/src/runners/enrolled/service.js";
import { createPortConnector } from "../../runner-host/src/runners/ports.js";
import { runnerIdentities } from "../../runner-host/src/runners/identity.js";
import { memoryEnrollment } from "./helpers/memory-enrollment.js";
import {
  dialPortTunnel,
  dialTunnel,
  listenerFactory,
} from "./helpers/tunnel.js";

const LOCAL_ID = "rnr_local";
const SESSION = "session-a";
const OTHER = "session-b";
const LEASE: ProcessLease = { pid: 4242, startTime: "100" };
const SWAPPED: ProcessLease = { pid: 4343, startTime: "200" };
const quiet = { info() {}, warn() {} };

/** What the scripted kernel reports; each test rewrites it. */
type World = {
  listener: ProcessLease[] | null;
  peer: () => Promise<ProcessLease[] | null>;
  sessionOwns: boolean;
};
const world: World = {
  listener: [LEASE],
  peer: async () => [LEASE],
  sessionOwns: true,
};
const ownership: PortOwnership = {
  listeners: async () => world.listener,
  peers: () => world.peer(),
  inSession: async (lease, session) =>
    world.sessionOwns && session.roots.includes(1) && lease.pid === LEASE.pid,
};

/** `true` advertises this build's frame version; a number, that version. */
const description = (
  previewTunnel: boolean | number,
  id: string
): RunnerDescription => ({
  runnerId: runnerIdFromWire(id),
  displayName: id,
  build: { version: "test" },
  protocol: 1,
  engines: [],
  capabilities: previewTunnel
    ? {
        previewTunnel: {
          version: previewTunnel === true ? PORT_FRAME_VERSION : previewTunnel,
        },
      }
    : {},
});

type Carrier = {
  name: "local" | "enrolled";
  runnerId: string;
  ports: PortService;
  /** Tokens the runner granted, in order. */
  tokens: string[];
  /** A runner call over the control connection. */
  call(op: "runner.describe" | "port.cancel", input: unknown): Promise<unknown>;
  /** Present a granted token again on a fresh data carrier. */
  replay(token: string): Promise<unknown>;
  /** Drop the control connection (and, enrolled, reconnect a new peer). */
  replace(): Promise<void>;
  /** Hold the runner's next data carrier until released. */
  holdCarrier(): () => void;
  close(): Promise<void>;
};

function portService(
  dial?: (token: string, signal: AbortSignal) => Promise<Duplex>
) {
  return new PortService({
    ownership,
    sessionProcesses: async (session) =>
      sessionToWire(session) === SESSION
        ? { roots: [1] }
        : sessionToWire(session) === OTHER
          ? { roots: [2] }
          : null,
    deniedPorts: () => [9],
    dial,
    peerWaitMs: 300,
  });
}

function recording(ports: PortService, tokens: string[]) {
  return {
    ...ports.calls,
    "port.connect": (
      input: Req<"port.connect">,
      context: ConnectionContext
    ) => {
      tokens.push(input.token);
      return ports.calls["port.connect"](input, context);
    },
  };
}

async function localCarrier(previewTunnel = true): Promise<Carrier> {
  const dir = mkdtempSync(join(tmpdir(), "port-local-"));
  const path = join(dir, "runner.sock");
  const nonce = randomUUID();
  const ports = portService();
  const tokens: string[] = [];
  let hold: Promise<void> | undefined;
  const served = await serveSocket(
    path,
    nonce,
    {
      calls: {
        "runner.describe": () => description(previewTunnel, LOCAL_ID),
        ...(previewTunnel && recording(ports, tokens)),
      },
    },
    undefined,
    undefined,
    undefined,
    (socket, token, initial) => {
      const go = () => ports.acceptLocal(socket, token, initial);
      if (hold) void hold.then(go);
      else go();
    }
  );
  const session = new LocalRunnerSession({
    description: description(previewTunnel, LOCAL_ID),
  });
  session.setEndpoint({ socket: path, nonce });
  await session.call(
    "runner.describe",
    {},
    { wait: true, signal: AbortSignal.timeout(5_000) }
  );
  return {
    name: "local",
    runnerId: LOCAL_ID,
    ports,
    tokens,
    child: session,
    call: (op, input) =>
      session.call(op as "runner.describe", input as never, { wait: true }),
    replay: (token) =>
      new Promise((resolve, reject) => {
        const socket = netConnect(path);
        socket.once("connect", () => {
          socket.write(portPreface(nonce, token));
          openCallerPortStream(socket).then(resolve, reject);
        });
        socket.once("error", reject);
      }),
    async replace() {
      session.setEndpoint(null);
      session.setEndpoint({ socket: path, nonce });
      await session.call("runner.describe", {}, { wait: true });
    },
    holdCarrier() {
      let release!: () => void;
      hold = new Promise((resolve) => (release = resolve));
      return () => {
        hold = undefined;
        release();
      };
    },
    async close() {
      ports.close();
      session.close();
      served.close();
      rmSync(dir, { recursive: true, force: true });
    },
  } as Carrier & { child: LocalRunnerSession };
}

async function enrolledCarrier(
  previewTunnel: boolean | number = true
): Promise<Carrier> {
  const enrolled = memoryEnrollment();
  const service = new RemoteRunnerService({
    registry: enrolled.registry,
    listenerFactory,
    host: "127.0.0.1",
    endpointHost: "127.0.0.1",
    log: quiet,
  });
  await service.startEnrolled();
  const endpoint = new URL((await service.artifactEndpoint("127.0.0.1")).origin)
    .origin;
  const credentials = {
    endpoint,
    ca: enrolled.ca.cert,
    cert: enrolled.cert,
    key: enrolled.key,
  };
  let hold: Promise<void> | undefined;
  const ports = portService(async (token, signal) => {
    if (hold) await hold;
    return dialPortTunnel({ ...credentials, token, signal });
  });
  const tokens: string[] = [];
  let control: Duplex | undefined;
  const attach = async () => {
    const epoch = service.connectionEpoch(enrolled.id);
    const io = await dialTunnel(credentials);
    io.on("error", () => {});
    serveOperationSocket(
      io,
      { kind: "enrolled" },
      {
        calls: {
          "runner.describe": () => description(previewTunnel, enrolled.id),
          "runner.health": () => {
            throw new RunnerCallError({ code: "unavailable", message: "none" });
          },
          ...(previewTunnel && recording(ports, tokens)),
        },
      }
    );
    control = io;
    for (let i = 0; i < 200; i++) {
      const now = service.connectionEpoch(enrolled.id);
      if (now !== undefined && now !== epoch) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("The enrolled runner did not connect");
  };
  await attach();
  return {
    name: "enrolled",
    runnerId: enrolled.id,
    ports,
    tokens,
    service,
    call: (op, input) =>
      service.call(enrolled.id, op as "runner.describe", input as never),
    replay: (token) => dialPortTunnel({ ...credentials, token }),
    async replace() {
      await attach();
    },
    holdCarrier() {
      let release!: () => void;
      hold = new Promise((resolve) => (release = resolve));
      return () => {
        hold = undefined;
        release();
      };
    },
    async close() {
      ports.close();
      control?.destroy();
      await service.close();
    },
  } as Carrier & { service: RemoteRunnerService };
}

function connector(carrier: Carrier) {
  return createPortConnector({
    child: () =>
      carrier.name === "local"
        ? ((carrier as unknown as { child: LocalRunnerSession }).child as never)
        : undefined,
    remote:
      carrier.name === "enrolled"
        ? (carrier as unknown as { service: RemoteRunnerService }).service
        : undefined,
    internalPorts: () => [8],
  });
}

const servers: Server[] = [];
async function target(onSocket: (socket: Socket) => void = (s) => s.pipe(s)) {
  const accepted: Socket[] = [];
  const received: Buffer[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    accepted.push(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk) => received.push(chunk));
    onSocket(socket);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    accepted,
    received: () => Buffer.concat(received).length,
  };
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (error: unknown) => error
  );
  expect(error, `expected ${code}`).toBeInstanceOf(RunnerCallError);
  expect((error as RunnerCallError).code).toBe(code);
}

function collect(stream: Duplex, bytes: number) {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= bytes) resolve(Buffer.concat(chunks));
    });
    stream.once("error", reject);
    stream.once("end", () => resolve(Buffer.concat(chunks)));
    stream.resume();
  });
}

beforeAll(async () => {
  await runnerIdentities.load({
    query: async () => ({
      rows: [
        {
          id: LOCAL_ID,
          name: "Local",
          built_in: true,
          revoked_at: null,
          default_runner_id: LOCAL_ID,
        },
        {
          id: "rnr_test",
          name: "test",
          built_in: false,
          revoked_at: null,
          default_runner_id: LOCAL_ID,
        },
      ],
    }),
  } as never);
});
afterEach(() => {
  world.listener = [LEASE];
  world.peer = async () => [LEASE];
  world.sessionOwns = true;
  for (const server of servers.splice(0)) server.close();
});
afterAll(async () => {
  await runnerIdentities.load({ query: async () => ({ rows: [] }) } as never);
});

describe.each([
  ["local", localCarrier],
  ["enrolled", enrolledCarrier],
] as const)("%s carrier", (_name, make) => {
  let carrier: Carrier;
  let ports: ReturnType<typeof createPortConnector>;
  beforeAll(async () => {
    carrier = await make();
    ports = connector(carrier);
  });
  afterAll(() => carrier.close());
  const open = (
    port: number,
    extra: { expectedLease?: ProcessLease; signal?: AbortSignal } = {}
  ) =>
    ports.connectPort(
      carrier.runnerId,
      {
        sessionId: SESSION,
        host: "localhost",
        port,
        expectedLease: extra.expectedLease,
      },
      extra.signal
    );

  it("round-trips a megabyte each way and returns the listener's lease", async () => {
    const { port } = await target();
    const { stream, lease } = await open(port);
    expect(lease).toEqual(LEASE);
    const payload = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    const echoed = collect(stream, payload.length);
    stream.write(payload);
    expect((await echoed).equals(payload)).toBe(true);
    stream.destroy();
  });

  it("refuses another session's, unowned, internal and non-loopback destinations", async () => {
    const { port, accepted } = await target();
    world.sessionOwns = false;
    await rejectsWith(open(port), "forbidden");
    world.sessionOwns = true;
    await rejectsWith(
      ports.connectPort(carrier.runnerId, {
        sessionId: OTHER,
        host: "127.0.0.1",
        port,
      }),
      "forbidden"
    );
    await rejectsWith(open(9), "forbidden");
    await rejectsWith(
      ports.connectPort(carrier.runnerId, {
        sessionId: SESSION,
        host: "10.0.0.1",
        port,
      }),
      "forbidden"
    );
    world.listener = null;
    await rejectsWith(open(port), "forbidden");
    // Nothing reached the target.
    expect(accepted).toHaveLength(0);
  });

  it("refuses a recycled port that no longer matches the pinned lease", async () => {
    const { port, accepted } = await target();
    const first = await open(port, { expectedLease: LEASE });
    first.stream.destroy();
    world.listener = [SWAPPED];
    await rejectsWith(open(port, { expectedLease: LEASE }), "forbidden");
    world.listener = [{ pid: LEASE.pid, startTime: "999" }];
    await rejectsWith(open(port, { expectedLease: LEASE }), "forbidden");
    expect(accepted).toHaveLength(1);
  });

  it("refuses a listener swapped after the grant, before READY, sending it nothing", async () => {
    const { port, accepted, received } = await target();
    world.peer = async () => [SWAPPED];
    await rejectsWith(open(port), "forbidden");
    expect(accepted).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(accepted[0]!.destroyed || accepted[0]!.readableEnded).toBe(true);
    expect(received()).toBe(0);
  });

  it("half-closes with FIN and keeps the reverse direction open", async () => {
    const { port } = await target((socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.once("end", () =>
        setTimeout(() => socket.end(Buffer.concat(chunks).reverse()), 20)
      );
    });
    const { stream } = await open(port);
    let reply = "";
    stream.on("data", (chunk: Buffer) => (reply += chunk.toString()));
    const ended = new Promise((resolve) => stream.once("end", resolve));
    stream.end("forward");
    await ended;
    expect(reply).toBe("drawrof");
  });

  it("applies credit backpressure to a slow consumer without starving control calls", async () => {
    let blocked = false;
    const total = 16 * 1024 * 1024;
    const { port } = await target((socket) => {
      const chunk = Buffer.alloc(64 * 1024, 1);
      let sent = 0;
      const pump = () => {
        while (sent < total) {
          sent += chunk.length;
          if (!socket.write(chunk)) {
            blocked = true;
            return void socket.once("drain", pump);
          }
        }
        socket.end();
      };
      pump();
    });
    const { stream } = await open(port);
    stream.pause();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = performance.now();
    await carrier.call("runner.describe", {});
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(blocked).toBe(true);
    // Bounded by the window plus one buffered read, never the whole payload.
    expect(stream.readableLength).toBeLessThanOrEqual(PORT_WINDOW + 64 * 1024);
    const all = await collect(stream, total);
    expect(all.length).toBe(total);
    stream.destroy();
  });

  it("cancels with an AbortSignal before and after READY", async () => {
    const { port } = await target();
    let release!: () => void;
    world.peer = () =>
      new Promise((resolve) => (release = () => resolve([LEASE])));
    const abort = new AbortController();
    const opening = open(port, { signal: abort.signal });
    await new Promise((resolve) => setTimeout(resolve, 50));
    abort.abort();
    await rejectsWith(opening, "cancelled");
    release?.();
    world.peer = async () => [LEASE];
    const after = new AbortController();
    const { stream } = await open(port, { signal: after.signal });
    const closed = new Promise((resolve) => stream.once("close", resolve));
    stream.on("error", () => {});
    after.abort();
    await closed;
    for (let i = 0; i < 50 && carrier.ports.size.active; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(carrier.ports.size).toEqual({ pending: 0, active: 0 });
  });

  it("ends an established stream with port.cancel", async () => {
    const { port } = await target();
    const { stream } = await open(port);
    stream.on("error", () => {});
    const closed = new Promise((resolve) => stream.once("close", resolve));
    const token = carrier.tokens.at(-1)!;
    expect(await carrier.call("port.cancel", { token })).toEqual({
      cancelled: true,
    });
    await closed;
    expect(stream.errored).toBeTruthy();
    expect(await carrier.call("port.cancel", { token })).toEqual({
      cancelled: false,
    });
  });

  it("rejects a replayed token", async () => {
    const { port } = await target();
    const { stream } = await open(port);
    const token = carrier.tokens.at(-1)!;
    await expect(carrier.replay(token)).rejects.toThrow(
      /forbidden|Unknown or used|invalid_token|refused/i
    );
    stream.destroy();
  });

  it("fails closed when the control connection is replaced mid-handshake", async () => {
    const { port, accepted } = await target();
    const release = carrier.holdCarrier();
    const opening = open(port).then(
      () => undefined,
      (error: unknown) => error
    );
    for (
      let i = 0;
      i < 100 && carrier.ports.size.pending + carrier.ports.size.active === 0;
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    await carrier.replace();
    release();
    const error = await opening;
    expect(error).toBeInstanceOf(RunnerCallError);
    expect(["unavailable", "forbidden", "cancelled"]).toContain(
      (error as RunnerCallError).code
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(accepted).toHaveLength(0);
    // The replaced connection still serves new streams.
    const { stream } = await open(port);
    stream.destroy();
  });
});

describe.each([
  ["local", localCarrier],
  ["enrolled", enrolledCarrier],
] as const)("%s runner without previewTunnel", (_name, make) => {
  it("is unsupported", async () => {
    const carrier = await make(false);
    try {
      await rejectsWith(
        connector(carrier).connectPort(carrier.runnerId, {
          sessionId: SESSION,
          host: "127.0.0.1",
          port: 80,
        }),
        "unsupported"
      );
    } finally {
      await carrier.close();
    }
  });
});

describe("an enrolled runner approved after startup", () => {
  const snapshot = (rows: Array<{ id: string; revoked: boolean }>) =>
    runnerIdentities.load({
      query: async () => ({
        rows: rows.map(({ id, revoked }) => ({
          id,
          name: id,
          built_in: id === LOCAL_ID,
          revoked_at: revoked ? new Date() : null,
          default_runner_id: LOCAL_ID,
        })),
      }),
    } as never);
  afterEach(() =>
    snapshot([
      { id: LOCAL_ID, revoked: false },
      { id: "rnr_test", revoked: false },
    ])
  );

  it("is reached though the startup snapshot does not list it", async () => {
    await snapshot([{ id: LOCAL_ID, revoked: false }]);
    const carrier = await enrolledCarrier();
    try {
      const { port } = await target();
      const { stream, lease } = await connector(carrier).connectPort(
        carrier.runnerId,
        { sessionId: SESSION, host: "127.0.0.1", port }
      );
      expect(lease).toEqual(LEASE);
      stream.destroy();
    } finally {
      await carrier.close();
    }
  });

  it("is refused once the snapshot marks it revoked", async () => {
    await snapshot([
      { id: LOCAL_ID, revoked: false },
      { id: "rnr_test", revoked: true },
    ]);
    const carrier = await enrolledCarrier();
    try {
      await rejectsWith(
        connector(carrier).connectPort(carrier.runnerId, {
          sessionId: SESSION,
          host: "127.0.0.1",
          port: 80,
        }),
        "unavailable"
      );
    } finally {
      await carrier.close();
    }
  });
});

it("refuses an enrolled runner on another preview frame version", async () => {
  const carrier = await enrolledCarrier(PORT_FRAME_VERSION + 1);
  try {
    const error = await connector(carrier)
      .connectPort(carrier.runnerId, {
        sessionId: SESSION,
        host: "127.0.0.1",
        port: 80,
      })
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(RunnerCallError);
    expect((error as RunnerCallError).code).toBe("unsupported");
    expect((error as RunnerCallError).message).toMatch(/doesn't match/);
  } finally {
    await carrier.close();
  }
});

it("names the preview tunnel subprotocol after the frame version", () => {
  expect(RUNNER_PORT_TUNNEL_PROTOCOL).toBe(
    `${RUNNER_TUNNEL_PROTOCOL}.preview-tunnel.${PORT_FRAME_VERSION}`
  );
});

it("refuses this server's own internal ports on the built-in runner", async () => {
  const carrier = await localCarrier();
  try {
    await rejectsWith(
      connector(carrier).connectPort(LOCAL_ID, {
        sessionId: SESSION,
        host: "127.0.0.1",
        port: 8,
      }),
      "forbidden"
    );
  } finally {
    await carrier.close();
  }
});
