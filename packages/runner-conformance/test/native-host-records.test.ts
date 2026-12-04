import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { Duplex } from "node:stream";
import os from "node:os";
import net from "node:net";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { rootCertificates } from "node:tls";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  HOST_FILES,
  encodeMessage,
  ndjsonDecoder,
} from "../../runner-client/src/host-framing.js";
import type {
  HostLaunch,
  ClientMessage,
  HostMessage,
} from "@dispatch/runner-protocol/host";
import { prepareFirstText } from "../../runner/src/host/host-env.js";
import { hostFixtureUpdates } from "../../runner/test/helpers/host-fixture-updates.js";
const here = path.dirname(fileURLToPath(import.meta.url)),
  repoRoot = path.resolve(here, "../../..");
const mainTs = fileURLToPath(
  new URL("../../runner/test/fixtures/runner-program-entry.ts", import.meta.url)
);
const embeddedBuild = { version: "1.0.0-fixture", revision: "a".repeat(40) };
const fakeAgent = path.join(repoRoot, "e2e/fixtures/fake-acp-agent.mjs");
let cwd: string;
beforeAll(() => {
  cwd = mkdtempSync("/tmp/host-native-cwd-");
  execFileSync("git", ["init", "-q", cwd]);
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
function launchFor(agentId: string, cwd: string): HostLaunch {
  return {
    agentId,
    cwd,
    engine: "claude",
    model: null,
    bins: { claudeBin: "claude", codexBin: null },
    systemPrompt: "Be brief.",
    mcp: {
      name: "dispatch",
      url: "http://127.0.0.1:1/api/mcp/agt_1",
      token: "tok",
    },
    env: {},
    pathPrefix: [],
    resumeSessionId: null,
  };
}
function hostLaunchFor(agentId: string, cwd: string): HostLaunch {
  const launch = launchFor(agentId, cwd);
  return { ...launch, bins: { ...launch.bins, adapter: { bin: fakeAgent } } };
}
const until = async (check: () => boolean | Promise<boolean>, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

it("sends one running welcome when a client attaches during the session write", async () => {
  const dir = mkdtempSync("/tmp/dispatch-acp-welcome-");
  const preload = path.join(dir, "hold-session-write.mjs");
  const pending = path.join(dir, "write-pending");
  const release = path.join(dir, "release-write");
  writeFileSync(
    preload,
    `import { mock } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
const { writeFile } = fs;
mock.module("node:fs/promises", () => ({
  ...fs,
  async writeFile(file, ...args) {
    if (file === ${JSON.stringify(path.join(dir, "session.json"))}) {
      writeFileSync(${JSON.stringify(pending)}, "");
      while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
    }
    return writeFile(file, ...args);
  },
}));
`
  );
  writeFileSync(
    path.join(dir, "launch.json"),
    JSON.stringify(hostLaunchFor("agt_starting", cwd))
  );
  const host = spawn(
    "bun",
    ["--preload", preload, mainTs, "agent-host", "--state", dir],
    { stdio: "ignore" }
  );
  const exited = once(host, "exit");
  let socket: net.Socket | undefined;
  try {
    await until(() => existsSync(pending), 5000);
    socket = net.createConnection(path.join(dir, "host.sock"));
    const messages: HostMessage[] = [];
    const decode = ndjsonDecoder<HostMessage>();
    socket.on("data", (chunk) => messages.push(...decode(chunk)));
    await once(socket, "connect");
    socket.write(
      encodeMessage({
        events: { version: 1 },
        type: "hello",
        fromSeq: 0,
        replayComplete: true,
      })
    );
    await until(() => messages.some((m) => m.type === "replay_complete"));

    writeFileSync(release, "");
    const welcomes = () => messages.filter((m) => m.type === "welcome");
    await until(() => welcomes().length >= 2);
    expect(welcomes().map((m) => m.running)).toEqual([false, true]);
  } finally {
    socket?.destroy();
    host.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
it("answers a client that connects before the engine is up only through its hello", async () => {
  // The client claims the host on connect but says hello a moment later.
  // If the engine comes up in between, the startup welcome must not reach
  // it as well as the hello's: a second running welcome replaces the one
  // in-flight requests were made under, and they answer "unavailable".
  const dir = mkdtempSync("/tmp/dispatch-acp-welcome-");
  const preload = path.join(dir, "hold-session-write.mjs");
  const pending = path.join(dir, "write-pending");
  const release = path.join(dir, "release-write");
  const started = path.join(dir, "start-finished");
  writeFileSync(
    preload,
    `import { mock } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
const { writeFile } = fs;
mock.module("node:fs/promises", () => ({
  ...fs,
  async writeFile(file, ...args) {
    if (file !== ${JSON.stringify(path.join(dir, "session.json"))})
      return writeFile(file, ...args);
    writeFileSync(${JSON.stringify(pending)}, "");
    while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
    await writeFile(file, ...args);
    // A timer runs after the start-up continuation that follows this write.
    setTimeout(() => writeFileSync(${JSON.stringify(started)}, ""), 0);
  },
}));
`
  );
  writeFileSync(
    path.join(dir, "launch.json"),
    JSON.stringify(hostLaunchFor("agt_starting", cwd))
  );
  const host = spawn(
    "bun",
    ["--preload", preload, mainTs, "agent-host", "--state", dir],
    { stdio: "ignore" }
  );
  const exited = once(host, "exit");
  let socket: net.Socket | undefined;
  try {
    await until(() => existsSync(pending), 5000);
    socket = net.createConnection(path.join(dir, "host.sock"));
    const messages: HostMessage[] = [];
    const decode = ndjsonDecoder<HostMessage>();
    socket.on("data", (chunk) => messages.push(...decode(chunk)));
    await once(socket, "connect");

    writeFileSync(release, "");
    await until(() => existsSync(started), 5000);
    socket.write(
      encodeMessage({
        events: { version: 1 },
        type: "hello",
        fromSeq: 0,
        replayComplete: true,
      })
    );
    await until(() => messages.some((m) => m.type === "replay_complete"));
    expect(
      messages.filter((m) => m.type === "welcome").map((m) => m.running)
    ).toEqual([true]);
  } finally {
    socket?.destroy();
    host.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
it("lists every file a host writes into its directory", async () => {
  const ca = path.join(cwd, "host-files-ca.pem");
  writeFileSync(ca, rootCertificates[0]!);
  const written = new Set<string>();
  // Between them the two engines reach every writer.
  for (const engine of ["codex", "opencode"] as const) {
    const dir = mkdtempSync("/tmp/dispatch-acp-files-");
    writeFileSync(
      path.join(dir, HOST_FILES.launch),
      JSON.stringify({
        ...hostLaunchFor(`agt_files_${engine}`, cwd),
        engine,
        reportTurnActivity: true,
        env: {},
        trustCaFile: ca,
        firstText: await prepareFirstText(dir, "Persona rule\n".repeat(6000)),
      })
    );
    const host = spawn("bun", [mainTs, "agent-host", "--state", dir], {
      stdio: "ignore",
    });
    const closed = once(host, "exit");
    let socket: net.Socket | undefined;
    try {
      await until(() => existsSync(path.join(dir, HOST_FILES.session)));
      socket = net.createConnection(path.join(dir, HOST_FILES.socket));
      const messages: HostMessage[] = [];
      const decode = ndjsonDecoder<HostMessage>();
      socket.on("data", (chunk) => messages.push(...decode(chunk)));
      await once(socket, "connect");
      socket.write(
        encodeMessage({ events: { version: 1 }, type: "hello", fromSeq: 0 })
      );
      await until(() =>
        messages.some((m) => m.type === "welcome" && m.running)
      );
      const { journalId } = messages.find((m) => m.type === "welcome")!;
      socket.write(
        encodeMessage({
          type: "prompt",
          id: "hold",
          journalId,
          text: "hold-turn",
        })
      );
      // Sample with the turn open, while the transient files still exist.
      await until(
        () =>
          existsSync(path.join(dir, HOST_FILES.turnActive)) &&
          existsSync(path.join(dir, HOST_FILES.receipts))
      );
      for (const name of readdirSync(dir)) written.add(name);
    } finally {
      socket?.destroy();
      host.kill();
      await closed;
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // The launcher writes the log and the service CA; no host run does.
  const { log, serviceMcpCa, ...byHost } = HOST_FILES;
  expect([...written].sort()).toEqual(Object.values(byHost).sort());
}, 30_000);
it("keeps a runner attachment across a passive inventory connection", async () => {
  const dir = mkdtempSync("/tmp/dispatch-acp-inventory-");
  const instanceId = "01234567-89ab-4cde-8fab-0123456789ab";
  writeFileSync(
    path.join(dir, "launch.json"),
    JSON.stringify({
      ...hostLaunchFor("agt_inventory", cwd),
      hostInstanceId: instanceId,
    })
  );
  const host = spawn("bun", [mainTs, "agent-host", "--state", dir], {
    stdio: "ignore",
  });
  const closed = once(host, "exit");
  const socketPath = path.join(dir, "host.sock");
  const clients: net.Socket[] = [];
  async function attach() {
    const messages: HostMessage[] = [];
    const socket = net.createConnection(socketPath);
    clients.push(socket);
    const decode = ndjsonDecoder<HostMessage>();
    socket.on("data", (chunk) => messages.push(...decode(chunk)));
    await once(socket, "connect");
    socket.write(
      encodeMessage({ events: { version: 1 }, type: "hello", fromSeq: 0 })
    );
    await until(() =>
      messages.some((message) => message.type === "welcome" && message.running)
    );
    return { socket, messages };
  }
  try {
    await until(() => {
      try {
        readFileSync(path.join(dir, "session.json"));
        return true;
      } catch {
        return false;
      }
    });
    const first = await attach();
    const passive = net.createConnection(socketPath);
    clients.push(passive);
    await once(passive, "connect");
    passive.end();
    await once(passive, "close");

    first.socket.write(
      encodeMessage({ events: { version: 1 }, type: "hello", fromSeq: 0 })
    );
    await until(
      () => first.messages.filter((m) => m.type === "welcome").length === 2
    );

    const second = await attach();
    for (const message of [...first.messages, ...second.messages]) {
      if (message.type !== "welcome") continue;
      expect(message.hostInstanceId).toBe(instanceId);
      expect(message.hostBuild).toEqual(embeddedBuild);
    }
  } finally {
    for (const client of clients) client.destroy();
    host.kill();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
});
it("checks live host quiescence and invalidates the lease on lost attachment", async () => {
  const dir = mkdtempSync("/tmp/dispatch-acp-quiesce-");
  const folder = mkdtempSync(path.join(cwd, "quiesce-"));
  const launch = launchFor("agt_quiesce", folder);
  launch.fullAccess = false;
  const adapter = {
    bin: "bun",
    args: [
      fileURLToPath(
        new URL(
          "../../runner/test/helpers/recycle-acp-fixture.ts",
          import.meta.url
        )
      ),
    ],
  };
  writeFileSync(
    path.join(dir, "launch.json"),
    JSON.stringify({
      ...launch,
      bins: { ...launch.bins, adapter },
      hostInstanceId: "01234567-89ab-4cde-8fab-0123456789ab",
    })
  );
  const host = spawn("bun", [mainTs, "agent-host", "--state", dir], {
    stdio: "ignore",
  });
  const exited = once(host, "exit");
  const clients: net.Socket[] = [];
  async function attach() {
    const socket = net.createConnection(path.join(dir, "host.sock"));
    clients.push(socket);
    const messages: HostMessage[] = [];
    const decode = ndjsonDecoder<HostMessage>();
    socket.on("data", (chunk) => messages.push(...decode(chunk)));
    await once(socket, "connect");
    const send = (...commands: ClientMessage[]) =>
      socket.write(commands.map(encodeMessage).join(""));
    send({ events: { version: 1 }, type: "hello", fromSeq: 0 });
    await until(() =>
      messages.some(
        (m) => m.type === "welcome" && m.running && m.quiesceSupported === true
      )
    );
    const quiesce = async (id: string, state: "idle" | "busy") => {
      send({ type: "quiesce", id });
      await until(() =>
        messages.some((m) => m.type === "quiesce_result" && m.id === id)
      );
      expect(messages).toContainEqual({ type: "quiesce_result", id, state });
    };
    const shutdown = async (id: string, accepted: boolean) => {
      send({ type: "shutdown", quiesceId: id });
      await until(() =>
        messages.some(
          (m) => m.type === "quiesce_shutdown_result" && m.id === id
        )
      );
      expect(messages).toContainEqual({
        type: "quiesce_shutdown_result",
        id,
        accepted,
      });
    };
    return { socket, messages, send, quiesce, shutdown };
  }
  const controlFile = path.join(folder, "recycle-command");
  async function control(value: unknown) {
    const next = controlFile + ".next";
    writeFileSync(next, value === "ask" ? "ask" : JSON.stringify(value));
    renameSync(next, controlFile);
    await until(() => !existsSync(controlFile));
  }
  try {
    await until(() => existsSync(path.join(dir, "session.json")));
    const a = await attach();
    await a.quiesce("release", "idle");
    a.send(
      { type: "release_quiesce", id: "wrong" },
      { type: "prompt", id: "deferred", text: "must not run" }
    );
    await until(() => a.messages.some((m) => m.type === "prompt_deferred"));
    a.send(
      { type: "release_quiesce", id: "release" },
      { type: "prompt", id: "submitted", text: "hold-turn" },
      { type: "quiesce", id: "during-pickup" }
    );
    await until(() =>
      a.messages.some(
        (m) => m.type === "quiesce_result" && m.id === "during-pickup"
      )
    );
    expect(a.messages).toContainEqual({
      type: "quiesce_result",
      id: "during-pickup",
      state: "busy",
    });
    await until(() =>
      a.messages.some(
        (m) =>
          m.type === "event" &&
          m.event.type === "turn" &&
          m.event.state === "settled"
      )
    );

    await control("ask");
    await until(() =>
      a.messages.some((m) => m.type === "permissions" && m.requests.length > 0)
    );
    await a.quiesce("pending-permission", "busy");
    const permissions = a.messages.find(
      (m) => m.type === "permissions" && m.requests.length > 0
    );
    if (permissions?.type !== "permissions")
      throw new Error("missing permission");
    a.send({
      type: "answer_permission",
      id: "answer",
      requestId: permissions.requests[0]!.id,
      optionId: "allow",
    });
    await until(() => existsSync(controlFile + ".answered"));

    // A state-only background entry is awaiting its metadata and cannot be
    // shown yet. It must still keep the host alive.
    await control(hostFixtureUpdates.watchStarted);
    await a.quiesce("background", "busy");
    await control(hostFixtureUpdates.watchCompleted);

    await a.quiesce("before-background", "idle");
    await control(hostFixtureUpdates.lateWorkStarted);
    await a.shutdown("before-background", false);
    await control(hostFixtureUpdates.lateWorkCompleted);

    await a.quiesce("before-self-turn", "idle");
    await control(hostFixtureUpdates.engineTurnStarted);
    await until(() =>
      a.messages.some(
        (m) =>
          m.type === "event" &&
          m.event.type === "turn" &&
          m.event.state === "started" &&
          m.event.origin === "engine"
      )
    );
    await a.shutdown("before-self-turn", false);
    await a.quiesce("self-turn", "busy");
    await control(hostFixtureUpdates.engineTurnSettled);
    await until(
      () =>
        a.messages.filter(
          (m) =>
            m.type === "event" &&
            m.event.type === "turn" &&
            m.event.state === "settled"
        ).length === 2
    );

    await a.quiesce("lost", "idle");
    const disconnected = once(a.socket, "close");
    a.socket.destroy();
    await disconnected;
    const b = await attach();
    await b.shutdown("lost", false);
    await b.quiesce("replacement-lease", "idle");
    await b.shutdown("replacement-lease", true);
    await exited;
  } finally {
    for (const client of clients) client.destroy();
    host.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true });
    rmSync(folder, { recursive: true, force: true });
  }
}, 20_000);
