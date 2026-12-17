import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import {
  connect,
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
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

const SESSION = sessionFromWire("session-a");

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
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

function service(
  options: Partial<ConstructorParameters<typeof PortService>[0]> = {}
) {
  return new PortService(options);
}

const token = () => randomBytes(32).toString("base64url");
const context = (closed?: AbortSignal) =>
  ({ closed, receiveBlob: async () => {}, emit() {} }) as never;

/** Grant, then present the token on a local data carrier. */
async function open(
  ports: PortService,
  port: number,
  extra: { t?: string; host?: string } = {}
): Promise<PortStream> {
  const t = extra.t ?? token();
  await ports.calls["port.connect"](
    { session: SESSION, token: t, host: extra.host ?? "localhost", port },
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
  it("connects any listener the runner can reach", async () => {
    // The test process's own listener: no agent session started it.
    const { port } = await target();
    const ports = service();
    const t = token();
    const result = await ports.calls["port.connect"](
      { session: SESSION, token: t, host: "127.0.0.1", port },
      context()
    );
    expect(result).toEqual({ accepted: true });
    const stream = await present(ports, t);
    expect(await echo(stream, "round trip")).toBe("round trip");
    stream.destroy();
  });

  it("dials the named host, not only loopback", async () => {
    const { port } = await target();
    const dialed: string[] = [];
    const ports = service({
      connect: (host, dialedPort) => {
        dialed.push(`${host}:${dialedPort}`);
        return connect({ host: "127.0.0.1", port, allowHalfOpen: true });
      },
    });
    const stream = await open(ports, port, { host: "192.168.1.50" });
    expect(await echo(stream, "lan")).toBe("lan");
    expect(dialed).toEqual([`192.168.1.50:${port}`]);
    stream.destroy();
  });

  it.each([
    ["an empty host", { host: "" }],
    ["a URL as host", { host: "http://example.test" }],
    ["a host with a port", { host: "example.test:80" }],
    ["an invalid port", { port: 70_000 }],
  ])("refuses %s as invalid", async (_name, change) => {
    await refused(
      service().calls["port.connect"](
        {
          session: SESSION,
          token: token(),
          host: "127.0.0.1",
          port: 80,
          ...change,
        },
        context()
      ),
      "invalid"
    );
  });

  it("reports a target that refuses the connection", async () => {
    const { port } = await target();
    const closed = servers.pop()!;
    await new Promise((resolve) => closed.close(resolve));
    // Not `unavailable`: that reads as the runner being down.
    await refused(open(service(), port), "not_found");
  });

  it("consumes a token exactly once", async () => {
    const { port } = await target();
    const ports = service();
    const t = token();
    const first = await open(ports, port, { t });
    await refused(present(ports, t), "forbidden");
    first.destroy();
    await refused(present(ports, token()), "forbidden");
  });

  it("expires an unused grant", async () => {
    const timers: Array<() => void> = [];
    const ports = service({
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
    const ports = service();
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
    const ports = service();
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
    const ports = service({ limits: { grants: 1 } });
    const grant = () =>
      ports.calls["port.connect"](
        { session: SESSION, token: token(), host: "127.0.0.1", port: 80 },
        context()
      );
    await grant();
    await refused(grant(), "busy");
  });

  it("bounds open streams with busy", async () => {
    const { port } = await target();
    const ports = service({ limits: { streams: 1 } });
    const first = await open(ports, port);
    expect(ports.size.active).toBe(1);
    await refused(open(ports, port), "busy");
    first.destroy();
  });

  it("half-closes: the caller's FIN ends the target's input, not its output", async () => {
    const { port } = await target((socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.once("end", () => socket.end(Buffer.concat(chunks).reverse()));
    });
    const ports = service();
    const stream = await open(ports, port);
    let reply = "";
    stream.on("data", (chunk: Buffer) => (reply += chunk.toString()));
    const ended = new Promise((resolve) => stream.once("end", resolve));
    stream.end("abc");
    await ended;
    expect(reply).toBe("cba");
  });
});
