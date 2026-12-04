import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Socket } from "node:net";
import { afterEach, expect, it } from "vitest";
import { localSessionHandlers } from "../src/local/sessions.js";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
it.each([undefined, 1, 2])(
  "gracefully replaces a host with events version %s without forwarding its journal",
  async (version) => {
    const root = mkdtempSync("/tmp/repl-");
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const id = "fixture";
    mkdirSync(join(root, id));
    const sockets: Socket[] = [];
    let shutdown = false;
    const server = createServer((socket) => {
      sockets.push(socket);
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const message = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (message.type === "hello")
            socket.write(
              JSON.stringify({
                type: "event",
                event: { sessionUpdate: "never-forward" },
              }) +
                "\n" +
                JSON.stringify({
                  type: "welcome",
                  ...(version ? { session: { eventsVersion: version } } : {}),
                }) +
                "\n"
            );
          if (message.type === "shutdown") {
            shutdown = true;
            socket.end();
          }
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(join(root, id, "host.sock"), resolve)
    );
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of sockets) s.destroy();
          server.close(() => resolve());
        })
    );
    const handlers = localSessionHandlers({
      root,
      entry: {
        prepare: async () => {},
        command: () => [],
        wrap: (command) => ({ bin: command[0] ?? "", args: command.slice(1) }),
        env: () => ({}),
        ownership: {
          create: (env) => ({ env, marker: "fixture" }),
          cleanup() {},
          members() {
            return [];
          },
        },
      },
    });
    cleanup.push(() => handlers.stop());
    await expect(
      handlers.opens!["session.attach"]!(
        { session: sessionFromWire(id) },
        { receiveBlob: () => Promise.resolve(), emit() {} }
      )
    ).rejects.toMatchObject({ code: "host_replaced" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(shutdown).toBe(true);
  }
);

it("keeps probe traffic off the caller's fresh, ungreeted socket", async () => {
  const root = mkdtempSync("/tmp/probe-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "fixture"));
  const sockets: Socket[] = [];
  const welcomed = Promise.withResolvers<void>();
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("data", () => {
      socket.write(
        JSON.stringify({
          type: "welcome",
          sessionProtocolVersion: 2,
          session: { eventsVersion: 1, adapter: null, engineProtocol: null },
          engine: "fixture",
          sessionId: "session",
          resumed: false,
          running: true,
          journalSeq: 0,
          journalId: "journal",
          commands: [],
          settings: [],
        }) + "\n"
      );
      // Startup output is legal after the probe's hello, but it must never
      // become output before the caller has established its own replay.
      socket.write(
        JSON.stringify({
          type: "event",
          v: 1,
          seq: 1,
          at: "now",
          event: { type: "session_info", title: "probe-only" },
        }) + "\n"
      );
      welcomed.resolve();
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(join(root, "fixture", "host.sock"), resolve)
  );
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      })
  );
  const handlers = localSessionHandlers({
    root,
    entry: {
      prepare: async () => {},
      command: () => [],
      wrap: (command) => ({ bin: command[0] ?? "", args: command.slice(1) }),
      env: () => ({}),
      ownership: {
        create: (env) => ({ env, marker: "fixture" }),
        cleanup() {},
        members() {
          return [];
        },
      },
    },
  });
  cleanup.push(() => handlers.stop());
  const opened = await handlers.opens!["session.attach"]!(
    { session: sessionFromWire("fixture") },
    { receiveBlob: () => Promise.resolve(), emit() {} }
  );
  cleanup.push(() => {
    opened.channel.destroy();
  });
  const output: string[] = [];
  opened.channel.on("data", (chunk) => output.push(String(chunk)));
  await welcomed.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(sockets).toHaveLength(2);
  expect(output).toEqual([]);
});
