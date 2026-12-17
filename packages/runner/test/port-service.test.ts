import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { duplexPair } from "node:stream";
import {
  RunnerCallError,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import {
  openCallerPortStream,
  type PortStream,
} from "@dispatch/runner-client/transport/port-stream";
import { PortService } from "../src/core/ports/service.js";
import {
  procOwnership,
  type PortOwnership,
  type ProcessLease,
} from "../src/core/ports/ownership.js";

const SESSION = sessionFromWire("session-a");
const OTHER = sessionFromWire("session-b");
const LEASE: ProcessLease = { pid: 4242, startTime: "100" };
const SWAPPED: ProcessLease = { pid: 4343, startTime: "200" };

const servers: Server[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

/** A target listener; `accepted` records each connection it sees. */
async function target(onSocket: (socket: Socket) => void = (s) => s.pipe(s)) {
  const accepted: Socket[] = [];
  const server = createServer((socket) => {
    accepted.push(socket);
    socket.on("error", () => {});
    onSocket(socket);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, accepted };
}

/** The scripted seam: one session owns LEASE; races are explicit. */
function scripted(overrides: Partial<PortOwnership> = {}): PortOwnership {
  return {
    listeners: async () => [LEASE],
    peers: async () => [LEASE],
    inSession: async (lease, session) =>
      lease.pid === LEASE.pid && session.roots.includes(1),
    ...overrides,
  };
}

function service(
  ownership: PortOwnership,
  options: Partial<ConstructorParameters<typeof PortService>[0]> = {}
) {
  return new PortService({
    ownership,
    sessionProcesses: async (session) =>
      session === SESSION
        ? { roots: [1] }
        : session === OTHER
          ? { roots: [2] }
          : null,
    deniedPorts: () => [9],
    peerWaitMs: 200,
    ...options,
  });
}

const token = () => randomBytes(32).toString("base64url");
const context = (closed?: AbortSignal) =>
  ({ closed, receiveBlob: async () => {}, emit() {} }) as never;

/** Grant, then present the token on a local data carrier. */
async function open(
  ports: PortService,
  port: number,
  extra: { expectedLease?: ProcessLease | null; t?: string } = {}
): Promise<PortStream> {
  const t = extra.t ?? token();
  await ports.calls["port.connect"](
    {
      session: SESSION,
      token: t,
      host: "localhost",
      port,
      expectedLease: extra.expectedLease,
    },
    context()
  );
  return present(ports, t);
}

function present(ports: PortService, t: string) {
  const [callerSide, runnerSide] = duplexPair();
  ports.acceptLocal(runnerSide, t, Buffer.alloc(0));
  return openCallerPortStream(callerSide).then((stream) =>
    stream.on("error", () => {})
  );
}

async function refused(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (error: unknown) => error
  );
  expect(error).toBeInstanceOf(RunnerCallError);
  expect((error as RunnerCallError).code).toBe(code);
}

function echo(stream: PortStream, text: string) {
  return new Promise<string>((resolve) => {
    let received = "";
    stream.on("data", (chunk: Buffer) => {
      received += chunk.toString();
      if (received.length >= text.length) resolve(received);
    });
    stream.write(text);
  });
}

describe("port.connect grants", () => {
  it("connects a session's own listener and pins its lease", async () => {
    const { port } = await target();
    const ports = service(scripted());
    const t = token();
    const result = await ports.calls["port.connect"](
      { session: SESSION, token: t, host: "::ffff:127.0.0.1", port },
      context()
    );
    expect(result).toEqual({ accepted: true, lease: LEASE });
    const stream = await present(ports, t);
    expect(await echo(stream, "round trip")).toBe("round trip");
    stream.destroy();
  });

  it.each([
    ["a non-loopback host", { host: "10.0.0.1" }, "forbidden"],
    ["the unspecified address", { host: "0.0.0.0" }, "forbidden"],
    ["link-local metadata", { host: "169.254.169.254" }, "forbidden"],
    ["a scoped address", { host: "fe80::1%eth0" }, "forbidden"],
    ["a DNS name", { host: "example.test" }, "forbidden"],
    ["an internal port", { port: 9 }, "forbidden"],
    ["an invalid port", { port: 70_000 }, "invalid"],
    ["an unknown session", { session: sessionFromWire("nobody") }, "not_found"],
  ])("refuses %s", async (_name, change, code) => {
    const ports = service(scripted());
    await refused(
      ports.calls["port.connect"](
        {
          session: SESSION,
          token: token(),
          host: "127.0.0.1",
          port: 80,
          ...change,
        },
        context()
      ),
      code
    );
  });

  it("refuses the runner's dynamic internal endpoint as it moves", async () => {
    let mcp = 7001;
    const ports = service(scripted(), { deniedPorts: () => [mcp] });
    const grant = (port: number) =>
      ports.calls["port.connect"](
        { session: SESSION, token: token(), host: "127.0.0.1", port },
        context()
      );
    await refused(grant(7001), "forbidden");
    mcp = 7002;
    await expect(grant(7001)).resolves.toMatchObject({ accepted: true });
    await refused(grant(7002), "forbidden");
  });

  it("refuses another session's listener, unverifiable owners and empty ports", async () => {
    await refused(
      service(scripted()).calls["port.connect"](
        { session: OTHER, token: token(), host: "127.0.0.1", port: 80 },
        context()
      ),
      "forbidden"
    );
    await refused(
      service(scripted({ listeners: async () => null })).calls["port.connect"](
        { session: SESSION, token: token(), host: "127.0.0.1", port: 80 },
        context()
      ),
      "forbidden"
    );
    await refused(
      service(scripted({ listeners: async () => [] })).calls["port.connect"](
        { session: SESSION, token: token(), host: "127.0.0.1", port: 80 },
        context()
      ),
      "not_found"
    );
  });

  it("refuses a recycled port whose listener no longer matches the pinned lease", async () => {
    const { port } = await target();
    const ports = service(scripted());
    const stream = await open(ports, port, { expectedLease: LEASE });
    stream.destroy();
    // The same pid restarted (new start time) or another process took over.
    for (const expectedLease of [{ pid: LEASE.pid, startTime: "999" }, SWAPPED])
      await refused(open(ports, port, { expectedLease }), "forbidden");
  });

  it("refuses a listener swapped between the check and the connect, before READY", async () => {
    const { port, accepted } = await target();
    const ports = service(scripted({ peers: async () => [SWAPPED] }));
    await refused(open(ports, port), "forbidden");
    expect(accepted).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(accepted[0]!.destroyed || accepted[0]!.readableEnded).toBe(true);
    expect(ports.size).toEqual({ pending: 0, active: 0 });
  });

  it("accepts a session worker taking connections for the leased listener", async () => {
    // uvicorn --reload, gunicorn, cluster: the parent listens, a child accepts.
    const WORKER: ProcessLease = { pid: LEASE.pid + 1, startTime: "300" };
    const { port } = await target();
    const shared = (worker: Partial<PortOwnership> = {}) =>
      scripted({
        listeners: async () => [LEASE, WORKER],
        peers: async () => [WORKER],
        inSession: async (lease, session) =>
          (lease.pid === LEASE.pid || lease.pid === WORKER.pid) &&
          session.roots.includes(1),
        ...worker,
      });
    const stream = await open(service(shared()), port);
    stream.destroy();
    // Repeat dials of the pinned parent reach its worker too.
    (await open(service(shared()), port, { expectedLease: LEASE })).destroy();
    // Node cluster's round-robin: the worker never holds the listener.
    (
      await open(service(shared({ listeners: async () => [LEASE] })), port)
    ).destroy();
    // A worker outside the session is refused.
    await refused(
      open(
        service(
          shared({
            inSession: async (lease) => lease.pid === LEASE.pid,
          })
        ),
        port
      ),
      "forbidden"
    );
    // So is one left behind once the pinned process stopped listening.
    let checks = 0;
    await refused(
      open(
        service(
          shared({
            // The grant sees the lease; the peer check no longer does.
            listeners: async () => (++checks === 1 ? [LEASE] : [WORKER]),
          })
        ),
        port
      ),
      "forbidden"
    );
  });

  it("refuses a peer it cannot verify, and times out one that never accepts", async () => {
    const { port } = await target();
    await refused(
      open(service(scripted({ peers: async () => null })), port),
      "forbidden"
    );
    // Still in the backlog: a busy server, not a security refusal.
    await refused(
      open(service(scripted({ peers: async () => [] })), port),
      "timeout"
    );
  });

  it("refuses, without an unhandled rejection, when the peer read throws", async () => {
    const { port, accepted } = await target();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const ports = service(
        scripted({
          peers: async () => {
            throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
              code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            });
          },
        })
      );
      const started = Date.now();
      await refused(open(ports, port), "forbidden");
      // An ERROR frame, not the caller's handshake timeout.
      expect(Date.now() - started).toBeLessThan(2_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(accepted[0]!.destroyed || accepted[0]!.readableEnded).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("waits for the listener to accept from its backlog", async () => {
    const { port } = await target();
    let calls = 0;
    const ports = service(
      scripted({ peers: async () => (++calls < 3 ? [] : [LEASE]) })
    );
    const stream = await open(ports, port);
    expect(calls).toBe(3);
    stream.destroy();
  });

  it("consumes a token exactly once", async () => {
    const { port } = await target();
    const ports = service(scripted());
    const t = token();
    const first = await open(ports, port, { t });
    await refused(present(ports, t), "forbidden");
    first.destroy();
    await refused(present(ports, token()), "forbidden");
  });

  it("expires an unused grant", async () => {
    const timers: Array<() => void> = [];
    const ports = service(scripted(), {
      clock: {
        after(_ms, callback) {
          timers.push(callback);
          return () => {};
        },
      },
    });
    const t = token();
    await ports.calls["port.connect"](
      { session: SESSION, token: t, host: "127.0.0.1", port: 80 },
      context()
    );
    expect(ports.size.pending).toBe(1);
    for (const fire of timers) fire();
    expect(ports.size.pending).toBe(0);
  });

  it("ends grants and streams with the control connection that asked", async () => {
    const { port } = await target();
    const ports = service(scripted());
    const control = new AbortController();
    const pendingToken = token();
    const activeToken = token();
    for (const t of [pendingToken, activeToken])
      await ports.calls["port.connect"](
        { session: SESSION, token: t, host: "127.0.0.1", port },
        context(control.signal)
      );
    const stream = await present(ports, activeToken);
    const closed = new Promise((resolve) => stream.once("close", resolve));
    control.abort();
    await closed;
    expect(stream.errored).toBeTruthy();
    await refused(present(ports, pendingToken), "forbidden");
  });

  it("cancels pending and active grants, and reports unknown tokens", async () => {
    const { port } = await target();
    const ports = service(scripted());
    const t = token();
    const stream = await open(ports, port, { t });
    const closed = new Promise((resolve) => stream.once("close", resolve));
    expect(await ports.calls["port.cancel"]({ token: t })).toEqual({
      cancelled: true,
    });
    await closed;
    expect(await ports.calls["port.cancel"]({ token: t })).toEqual({
      cancelled: false,
    });
  });

  it("bounds pending grants with busy", async () => {
    const ports = service(scripted(), { limits: { grants: 1 } });
    const grant = () =>
      ports.calls["port.connect"](
        { session: SESSION, token: token(), host: "127.0.0.1", port: 80 },
        context()
      );
    await grant();
    await refused(grant(), "busy");
  });

  it("half-closes: the caller's FIN ends the target's input, not its output", async () => {
    const { port } = await target((socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.once("end", () => socket.end(Buffer.concat(chunks).reverse()));
    });
    const ports = service(scripted());
    const stream = await open(ports, port);
    let reply = "";
    stream.on("data", (chunk: Buffer) => (reply += chunk.toString()));
    const ended = new Promise((resolve) => stream.once("end", resolve));
    stream.end("abc");
    await ended;
    expect(reply).toBe("cba");
  });
});

describe.runIf(process.platform === "linux")(
  "with real /proc ownership",
  () => {
    async function child() {
      const script = `require("net").createServer((s) => s.pipe(s)).listen(0, "127.0.0.1", function () { console.log(this.address().port) })`;
      const proc = spawn(process.execPath, ["-e", script], {
        env: { PATH: process.env.PATH },
      });
      children.push(proc);
      const port = Number(
        await new Promise<string>((resolve) =>
          createInterface({ input: proc.stdout! }).once("line", resolve)
        )
      );
      return { pid: proc.pid!, port };
    }

    it.runIf(spawnSync("python3", ["--version"]).status === 0)(
      "reaches a worker that accepts on its parent's listening socket",
      async () => {
        // The parent binds and never accepts; a forked child accepts.
        const script = [
          "import os, socket, sys, time",
          "s = socket.socket()",
          "s.bind(('127.0.0.1', 0))",
          "s.listen()",
          "print(s.getsockname()[1], flush=True)",
          "if os.fork() == 0:",
          "    while True:",
          "        c, _ = s.accept()",
          "        c.sendall(c.recv(64))",
          "        c.close()",
          "while True: time.sleep(60)",
        ].join("\n");
        // Its own process group, so the forked worker dies with it.
        const proc = spawn("python3", ["-c", script], {
          env: { PATH: process.env.PATH },
          detached: true,
        });
        onTestFinished(() => {
          try {
            process.kill(-proc.pid!, "SIGKILL");
          } catch {
            // Already gone.
          }
        });
        const port = Number(
          await new Promise<string>((resolve) =>
            createInterface({ input: proc.stdout! }).once("line", resolve)
          )
        );
        const ports = new PortService({
          ownership: procOwnership(),
          sessionProcesses: async () => ({ roots: [proc.pid!] }),
          deniedPorts: () => [],
        });
        const t = token();
        const { lease } = await ports.calls["port.connect"](
          { session: SESSION, token: t, host: "127.0.0.1", port },
          context()
        );
        expect(lease.pid).toBe(proc.pid);
        const stream = await present(ports, t);
        expect(await echo(stream, "via worker")).toBe("via worker");
        stream.destroy();
      }
    );

    it("reaches a Node cluster worker handed connections round-robin", async () => {
      // The primary alone listens and accepts, then hands each socket over.
      const dir = await mkdtemp(join(tmpdir(), "port-cluster-"));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const file = join(dir, "server.cjs");
      await writeFile(
        file,
        [
          'const cluster = require("node:cluster");',
          'const net = require("node:net");',
          "cluster.schedulingPolicy = cluster.SCHED_RR;",
          "if (cluster.isPrimary) {",
          "  cluster.fork();",
          '  cluster.on("listening", (_w, address) => console.log(address.port));',
          "} else {",
          '  net.createServer((s) => s.pipe(s)).listen(0, "127.0.0.1");',
          "}",
        ].join("\n")
      );
      const proc = spawn(process.execPath, [file], {
        env: { PATH: process.env.PATH },
        detached: true,
      });
      onTestFinished(() => {
        try {
          process.kill(-proc.pid!, "SIGKILL");
        } catch {
          // Already gone.
        }
      });
      const port = Number(
        await new Promise<string>((resolve) =>
          createInterface({ input: proc.stdout! }).once("line", resolve)
        )
      );
      const ports = new PortService({
        ownership: procOwnership(),
        sessionProcesses: async () => ({ roots: [proc.pid!] }),
        deniedPorts: () => [],
      });
      for (const word of ["one", "two"]) {
        const t = token();
        const { lease } = await ports.calls["port.connect"](
          { session: SESSION, token: t, host: "127.0.0.1", port },
          context()
        );
        expect(lease.pid).toBe(proc.pid);
        const stream = await present(ports, t);
        expect(await echo(stream, word)).toBe(word);
        stream.destroy();
      }
    });

    it("grants only the owning session's listener and verifies the peer", async () => {
      const mine = await child();
      const theirs = await child();
      const ports = new PortService({
        ownership: procOwnership(),
        sessionProcesses: async (session) =>
          session === SESSION ? { roots: [mine.pid] } : { roots: [theirs.pid] },
        deniedPorts: () => [],
      });
      const t = token();
      const { lease } = await ports.calls["port.connect"](
        { session: SESSION, token: t, host: "127.0.0.1", port: mine.port },
        context()
      );
      expect(lease.pid).toBe(mine.pid);
      const stream = await present(ports, t);
      expect(await echo(stream, "through /proc")).toBe("through /proc");
      stream.destroy();
      // The other session's listener, and this session's own listener named
      // under the other session, are both refused.
      await refused(
        ports.calls["port.connect"](
          {
            session: SESSION,
            token: token(),
            host: "127.0.0.1",
            port: theirs.port,
          },
          context()
        ),
        "forbidden"
      );
      await refused(
        ports.calls["port.connect"](
          {
            session: OTHER,
            token: token(),
            host: "127.0.0.1",
            port: mine.port,
          },
          context()
        ),
        "forbidden"
      );
      // The test process's own listener is in no session.
      const own = await target();
      await refused(
        ports.calls["port.connect"](
          {
            session: SESSION,
            token: token(),
            host: "127.0.0.1",
            port: own.port,
          },
          context()
        ),
        "forbidden"
      );
    });
  }
);
