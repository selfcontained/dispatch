import {
  applied,
  pathFromWire,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, connect, type Socket } from "node:net";
import { once } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { afterEach, expect, it } from "vitest";
import { LocalSocketConnection } from "@dispatch/runner-client/transport/local-socket";

import { serveOperationSocket } from "../src/local/socket-server.js";
import { RetainedRequests } from "../src/local/request-results.js";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});
it.each([
  { kind: "local", large: false },
  { kind: "enrolled", large: false },
  { kind: "enrolled", large: true },
] as const)(
  "reconciles lost exec/open replies once on $kind (large=$large)",
  async ({ kind, large }) => {
    const root = await mkdtemp(join(tmpdir(), "receipt-socket-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const sockets = new Set<Socket>();
    const clients: LocalSocketConnection[] = [];
    const stdout = large ? "x".repeat(17 * 1024 * 1024) : "remembered";
    const stderr = large ? "y".repeat(17 * 1024 * 1024) : "";
    let executions = 0,
      terminals = 0;
    let original: PassThrough | undefined;
    const receipts = new RetainedRequests(root);
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      serveOperationSocket(
        socket,
        kind === "local" ? { kind, nonce: "nonce" } : { kind },
        {
          calls: {
            "checkout.exec": async () => {
              if (++executions === 1) queueMicrotask(() => socket.destroy());
              return { stdout, stderr, exitCode: 0 };
            },
          },
          opens: {
            "terminal.open": async () => {
              terminals++;
              original = new PassThrough();
              queueMicrotask(() => socket.destroy());
              return {
                info: { cwd: "/tmp", host: "test", user: "test" },
                channel: original,
              };
            },
          },
        },
        undefined,
        receipts
      );
    });
    const socketPath = join(root, "runner.sock");
    server.listen(socketPath);
    await once(server, "listening");
    cleanups.push(async () => {
      for (const client of clients) client.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    async function dial() {
      let client: LocalSocketConnection;
      if (kind === "local")
        client = await LocalSocketConnection.connect({
          socket: socketPath,
          nonce: "nonce",
        });
      else {
        const socket = connect(socketPath);
        await once(socket, "connect");
        client = LocalSocketConnection.fromAuthenticatedSocket(socket);
      }
      clients.push(client);
      return client;
    }
    const command = {
      requestId: "exec-one",
      target: { path: pathFromWire("/tmp") },
      guard: { path: "tools", digest: "digest" },
      argv: ["noop"],
      env: {},
      timeoutMs: 1000,
      maxOutput: null,
      shell: "direct" as const,
    };
    await expect(
      (await dial()).call("checkout.exec", command).then(applied)
    ).rejects.toMatchObject({ code: "unknown_outcome" });
    expect(
      applied(await (await dial()).call("checkout.exec", command))
    ).toMatchObject({
      stdout,
      stderr,
    });
    expect(executions).toBe(1);
    const terminal = {
      requestId: "pty-one",
      target: { path: pathFromWire("/tmp") },
      cols: 80,
      rows: 24,
    };
    await expect(
      (await dial()).openChannel("terminal.open", terminal).then(applied)
    ).rejects.toMatchObject({ code: "unknown_outcome" });
    const replay = applied(
      await (await dial()).openChannel("terminal.open", terminal)
    );
    expect(replay.info).toMatchObject({ cwd: "/tmp" });
    for await (const _chunk of replay.channel) {
      /* A creation receipt never spawns or attaches a replacement PTY. */
    }
    expect(terminals).toBe(1);
    await expect.poll(() => original?.destroyed).toBe(true);
  }
);

it("keeps a generated request ID across a waiting client's reconnect", async () => {
  const { LocalRunnerSession } =
    await import("@dispatch/runner-client/session");
  const root = await mkdtemp(join(tmpdir(), "receipt-reconnect-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const sockets = new Set<Socket>();
  let executions = 0;
  const receipts = new RetainedRequests(root);
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    serveOperationSocket(
      socket,
      { kind: "local", nonce: "nonce" },
      {
        calls: {
          "checkout.exec": async () => {
            executions++;
            queueMicrotask(() => socket.destroy());
            return { stdout: "once", stderr: "", exitCode: 0 };
          },
        },
      },
      undefined,
      receipts
    );
  });
  const socketPath = join(root, "runner.sock");
  server.listen(socketPath);
  await once(server, "listening");
  const session = new LocalRunnerSession({
    description: {} as never,
    retry: { initialMs: 5, maxMs: 10 },
  });
  session.setEndpoint({ socket: socketPath, nonce: "nonce" });
  cleanups.push(async () => {
    session.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const result = applied(
    await session.call(
      "checkout.exec",
      {
        target: { path: pathFromWire("/tmp") },
        guard: { path: "tools", digest: "digest" },
        argv: ["noop"],
        env: {},
        timeoutMs: 1000,
        maxOutput: null,
        shell: "direct",
      },
      { wait: true, signal: AbortSignal.timeout(3000) }
    )
  );
  expect(result.stdout).toBe("once");
  expect(executions).toBe(1);
});

it("keeps native uploads usable while a request-ID effect is still running", async () => {
  const root = await mkdtemp(join(tmpdir(), "receipt-upload-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const sockets = new Set<Socket>();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  let files = 0;
  const receipts = new RetainedRequests(root);
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    serveOperationSocket(
      socket,
      { kind: "enrolled" },
      {
        calls: {
          "engine.update.spawn": async () => {
            await pending;
            return { operationId: "effect", pid: 1 };
          },
          "files.put": async (input, context) => {
            files++;
            let body = "";
            await context.receiveBlob(
              input.blob,
              new Writable({
                write(chunk, _, done) {
                  body += chunk.toString();
                  done();
                },
              })
            );
            expect(body).toBe("body");
            return { path: pathFromWire("/tmp/file") };
          },
        },
      },
      undefined,
      receipts
    );
  });
  server.listen(join(root, "runner.sock"));
  await once(server, "listening");
  const socket = connect(join(root, "runner.sock"));
  await once(socket, "connect");
  const client = LocalSocketConnection.fromAuthenticatedSocket(socket);
  cleanups.push(async () => {
    release();
    client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const spawn = client
    .call("engine.update.spawn", {
      requestId: "slow",
      command: { executable: "fake", args: [] },
      timeoutMs: 1000,
    })
    .then(applied);
  void spawn.catch(() => {});
  const file = {
    session: sessionFromWire("session"),
    name: "file",
    digest: "digest",
    size: 4,
    blob: "upload:one",
  };
  expect(
    applied(
      await client.putFile(file, () => Readable.from([Buffer.from("body")]))
    )
  ).toEqual({
    path: "/tmp/file",
  });
  expect(
    applied(
      await client.putFile({ ...file, blob: "upload:two" }, () =>
        Readable.from([Buffer.from("body")])
      )
    )
  ).toEqual({ path: "/tmp/file" });
  expect(files).toBe(2);
  release();
  expect(await spawn).toEqual({ operationId: "effect", pid: 1 });
});
