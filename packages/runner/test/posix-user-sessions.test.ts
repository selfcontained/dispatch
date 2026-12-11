/*
 * The `posix-user` session ports and the local runner's session family over
 * real files, processes and sockets: the records older builds write are the
 * records read, hosts are identified as older builds identify them, and the
 * attach channel carries a host's frames as contract messages.
 */
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import {
  watch,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RunnerCallError,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { createSessionCore } from "../src/core/sessions.js";
import { localSessionHandlers } from "../src/local/sessions.js";
import {
  hostCommandFor,
  inspectHostDir,
  posixUserLayout,
  posixUserProcesses,
  posixUserState,
  type PosixHostEntry,
} from "../src/platform/posix-user/sessions.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanups.splice(0).reverse()) await run();
});

/** Short: host sockets must fit macOS's 104-byte limit. */
function root() {
  const dir = mkdtempSync("/tmp/pu-");
  watched.add(dir);
  cleanups.push(() => {
    watched.delete(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const changed = new EventEmitter();
const watched = new Set<string>();
const until = (check: () => boolean, _ms?: number) =>
  new Promise<void>((resolve, reject) => {
    const watchers = [...watched].map((dir) =>
      watch(dir, { recursive: true }, () => notify())
    );
    function cleanup() {
      changed.off("change", notify);
      for (const watcher of watchers) watcher.close();
    }
    function notify() {
      try {
        if (check()) {
          cleanup();
          resolve();
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    }
    changed.on("change", notify);
    notify();
  });

/** A process whose command line ends like a host's for `dir`. */
function fakeHost(dir: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1e9)", "agent-host", "--state", dir],
    { stdio: "ignore", env: { ...process.env, ...extraEnv } }
  );
  cleanups.push(() => {
    child.kill("SIGKILL");
  });
  child.once("close", () => changed.emit("change"));
  return child;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function entry(cleaned: string[] = []): PosixHostEntry {
  return {
    command: () => [process.execPath, "-e", "setInterval(() => {}, 1e9)"],
    wrap: (command) => ({ bin: command[0]!, args: command.slice(1) }),
    env: () => ({ PATH: process.env.PATH }),
    ownership: {
      create: (env) => {
        const marker = `TEST_OWNED_${Math.random().toString(16).slice(2)}=1`;
        const [key, value] = marker.split("=");
        return { marker, env: { ...env, [key!]: value } };
      },
      cleanup: (marker) => {
        cleaned.push(marker);
      },
      members: () => [],
    },
    prepare: async () => {},
  };
}

describe("posix-user layout and records", () => {
  it("names the files every build reads and tracks directories with a host record", async () => {
    const dir = root();
    const layout = posixUserLayout(dir);
    expect(layout.hostDir("agt_1")).toBe(join(dir, "agt_1"));
    expect(layout.socket("agt_1")).toBe(join(dir, "agt_1", "host.sock"));
    expect(layout.identityFile("agt_1")).toBe(join(dir, "agt_1", "ownership"));
    expect(layout.logFile("agt_1")).toBe(join(dir, "agt_1", "host.log"));
    expect(() => layout.hostDir("..")).toThrow();
    expect(() => layout.hostDir("a/b")).toThrow();

    for (const [key, file] of [
      ["agt_owned", "ownership"],
      ["agt_pid", "host.pid"],
      ["agt_launch_only", "launch.json"],
    ]) {
      mkdirSync(join(dir, key!));
      writeFileSync(join(dir, key!, file!), "x");
    }
    writeFileSync(join(dir, "stray-file"), "x");
    expect(await layout.trackedKeys()).toEqual(["agt_owned", "agt_pid"]);
  });

  it("keeps the record as the bare marker older builds write and read", async () => {
    const dir = root();
    const layout = posixUserLayout(dir);
    const processes = posixUserProcesses(layout, entry());
    const identity = processes.parseIdentity(
      "RUNNER_OWNED_0123456789abcdef0123456789abcdef=1\n",
      "agt_1"
    );
    expect(identity).toEqual({
      marker: "RUNNER_OWNED_0123456789abcdef0123456789abcdef=1",
      dir: join(dir, "agt_1"),
    });
    expect(processes.formatIdentity!(identity, { extra: 1 })).toBe(
      identity.marker
    );
    expect(() => processes.parseIdentity("", "agt_1")).toThrow();
    expect(() => processes.parseIdentity("a b", "agt_1")).toThrow();

    const file = layout.identityFile("agt_1");
    await posixUserState.write(file, identity.marker);
    expect(readFileSync(file, "utf8")).toBe(identity.marker);
    const handle = await posixUserState.openPrivate(file);
    expect(await handle!.trusted()).toBe(true);
    await handle!.close();
  });
});
/** A v1 host on `socket` that answers hello and echoes client frames. */
async function v1Host(socket: string, agentId: string) {
  const received: unknown[] = [];
  const connections: Socket[] = [];
  const server: Server = createServer((connection) => {
    connections.push(connection);
    connection.once("close", () => changed.emit("change"));
    let buffer = "";
    connection.on("data", (chunk) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        queueMicrotask(() => changed.emit("change"));
        if (
          message.type !== "hello" ||
          message.fromSeq !== Number.MAX_SAFE_INTEGER
        )
          received.push(message);
        if (message.type === "hello")
          connection.write(
            [
              {
                session: {
                  eventsVersion: 1,
                  adapter: null,
                  engineProtocol: null,
                },
                commands: [],
                settings: [],
                type: "welcome",
                sessionProtocolVersion: 2,
                engine: "claude",
                resumed: false,
                agentId,
                sessionId: "s1",
                running: true,
                journalSeq: 1,
                journalId: "j1",
              },
              "",
              "not json",
              {
                v: 1,
                type: "event",
                seq: 1,
                at: "now",
                event: { type: "turn", agentId, state: "settled" },
              },
              {
                type: "mcp_inventory_result",
                id: "inv-other",
                result: { agentId: "agt_other", status: "ok", inventory: null },
              },
              {
                type: "mcp_inventory_result",
                id: "inv-own",
                result: { agentId, status: "ok", inventory: null },
              },
            ]
              .map((frame) =>
                typeof frame === "string" ? frame : JSON.stringify(frame)
              )
              .join("\n") + "\n"
          );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  cleanups.push(() => {
    for (const connection of connections) connection.destroy();
    server.close();
  });
  return { received, connections };
}

function lines(channel: NodeJS.ReadableStream, count: number) {
  return new Promise<Record<string, unknown>[]>((resolve) => {
    const frames: Record<string, unknown>[] = [];
    let buffer = "";
    channel.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        frames.push(JSON.parse(buffer.slice(0, index)));
        buffer = buffer.slice(index + 1);
        if (frames.length === count) resolve(frames);
      }
    });
  });
}

const context = { receiveBlob: () => Promise.resolve(), emit: () => {} };

it("attaches by dialling the host, decoding its frames without the agent id", async () => {
  const dir = root();
  const key = "agt_attach";
  mkdirSync(join(dir, key));
  const host = await v1Host(join(dir, key, "host.sock"), key);
  const handlers = localSessionHandlers({ root: dir, entry: entry() });
  cleanups.push(() => handlers.stop());
  const { info, channel } = await handlers.opens!["session.attach"]!(
    { session: sessionFromWire(key) },
    context
  );
  expect(info).toEqual({});
  const received = lines(channel, 4);
  channel.write(
    JSON.stringify({
      events: { version: 1 },
      type: "hello",
      fromSeq: 0,
      journalId: null,
    }) + "\n"
  );
  const frames = await received;
  expect(frames.map((frame) => frame.type)).toEqual([
    "welcome",
    "event",
    "error",
    "mcp_inventory_result",
  ]);
  expect(JSON.stringify(frames)).not.toContain(key);
  expect(frames[2]).toMatchObject({ id: "inv-other" });
  expect(frames[3]).toMatchObject({
    id: "inv-own",
    result: { status: "ok" },
  });
  // The client's frames reach the host as written.
  expect(host.received).toEqual([
    { events: { version: 1 }, type: "hello", fromSeq: 0, journalId: null },
  ]);
  // Closing the channel closes the host connection.
  channel.destroy();
  await until(() => host.connections.every((socket) => socket.destroyed));
});
it("while frozen, drops frames that write on an open attach channel and passes reads and idle stops", async () => {
  const dir = root();
  const key = "agt_fenced";
  mkdirSync(join(dir, key));
  const host = await v1Host(join(dir, key, "host.sock"), key);
  const fence = { frozen: false };
  const handlers = localSessionHandlers({
    root: dir,
    entry: entry(),
    fence,
    sweepMs: null,
  });
  cleanups.push(() => handlers.stop());
  const { channel } = await handlers.opens!["session.attach"]!(
    { session: sessionFromWire(key) },
    context
  );
  const send = (frame: object) => channel.write(JSON.stringify(frame) + "\n");
  send({
    events: { version: 1 },
    type: "hello",
    fromSeq: 0,
    journalId: null,
  });
  await until(() => host.received.length === 1);
  fence.frozen = true;
  send({ type: "prompt", id: "p1", text: "work" });
  send({ type: "shutdown", force: true });
  send({ type: "ping" });
  send({ type: "shutdown", idleOnly: true });
  await until(() => host.received.length === 3);
  fence.frozen = false;
  send({ type: "prompt", id: "p2", text: "after thaw" });
  await until(() => host.received.length === 4);
  expect(
    host.received.map((frame) => (frame as { type: string }).type)
  ).toEqual(["hello", "ping", "shutdown", "prompt"]);
  expect(host.received[2]).toEqual({ type: "shutdown", idleOnly: true });
  expect(host.received[3]).toMatchObject({ id: "p2" });
  channel.destroy();
});
