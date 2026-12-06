import { createFakeAcpAgent } from "../../runner/test/helpers/fake-acp-agent.js";
import { onFixtureChange } from "../../runner/test/helpers/js-fixture-process.js";
import {
  createInProcessHost,
  startInProcessHost,
} from "./helpers/inprocess-host.js";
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
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) listener();
};
const stopObservingFixture = onFixtureChange(changed);
afterAll(stopObservingFixture);
const until = (check: () => boolean, _guard?: number) =>
  check()
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const listener = () => {
          if (check()) {
            listeners.delete(listener);
            resolve();
          }
        };
        listeners.add(listener);
      });
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

it.each([false, true])(
  "welcomes a client attached across session persistence (hello delayed: %s)",
  async (delayedHello) => {
    const dir = mkdtempSync("/tmp/host-write-barrier-");
    writeFileSync(
      path.join(dir, "launch.json"),
      JSON.stringify(hostLaunchFor("agt_starting", cwd))
    );
    const entered = deferred(),
      release = deferred();
    const host = createInProcessHost(dir, async () => {
      entered.resolve();
      await release.promise;
    });
    const exited = once(host, "exit");
    let socket: net.Socket | undefined;
    try {
      await entered.promise;
      socket = net.createConnection(path.join(dir, "host.sock"));
      const messages: HostMessage[] = [],
        decode = ndjsonDecoder<HostMessage>();
      socket.on("data", (chunk) => {
        messages.push(...decode(chunk));
        changed();
      });
      await once(socket, "connect");
      const hello = () =>
        socket!.write(
          encodeMessage({
            events: { version: 1 },
            type: "hello",
            fromSeq: 0,
            replayComplete: true,
          })
        );
      if (!delayedHello) {
        hello();
        await until(() =>
          messages.some((message) => message.type === "replay_complete")
        );
      }
      release.resolve();
      await host.ready;
      if (delayedHello) hello();
      await until(() =>
        messages.some(
          (message) => message.type === "welcome" && message.running
        )
      );
      expect(
        messages
          .filter((message) => message.type === "welcome")
          .map((message) => message.running)
      ).toEqual(delayedHello ? [true] : [false, true]);
    } finally {
      release.resolve();
      await host.ready;
      socket?.destroy();
      host.kill();
      await exited;
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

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
    const host = await startInProcessHost(dir);
    const closed = once(host, "exit");
    let socket: net.Socket | undefined;
    try {
      await until(() => existsSync(path.join(dir, HOST_FILES.session)));
      socket = net.createConnection(path.join(dir, HOST_FILES.socket));
      const messages: HostMessage[] = [];
      const decode = ndjsonDecoder<HostMessage>();
      socket.on("data", (chunk) => {
        messages.push(...decode(chunk));
        changed();
      });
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
  const host = await startInProcessHost(dir);
  const closed = once(host, "exit");
  const socketPath = path.join(dir, "host.sock");
  const clients: net.Socket[] = [];
  async function attach() {
    const messages: HostMessage[] = [];
    const socket = net.createConnection(socketPath);
    clients.push(socket);
    const decode = ndjsonDecoder<HostMessage>();
    socket.on("data", (chunk) => {
      messages.push(...decode(chunk));
      changed();
    });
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
  const turnHeld = Promise.withResolvers<void>();
  const fake = createFakeAcpAgent({
    backgroundTasks: true,
    async turn(prompt, emit) {
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: prompt },
      });
      if (prompt.includes("hold-turn")) await turnHeld.promise;
      return "end_turn";
    },
  });
  const host = await startInProcessHost(dir, { spawn: () => fake.child });
  const exited = once(host, "exit");
  const clients: net.Socket[] = [];
  async function attach() {
    const socket = net.createConnection(path.join(dir, "host.sock"));
    clients.push(socket);
    const messages: HostMessage[] = [];
    const decode = ndjsonDecoder<HostMessage>();
    socket.on("data", (chunk) => {
      messages.push(...decode(chunk));
      changed();
    });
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
  let answered: Promise<unknown> | undefined;
  async function control(value: unknown) {
    const session =
      fake.seen.newSession.at(-1) ?? fake.seen.resumeSession.at(-1)!;
    const id = "sessionId" in session ? session.sessionId : "sess_1";
    if (value === "ask") answered = fake.ask(id);
    else fake.wireUpdate(id, value);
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
    turnHeld.resolve();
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
    await answered;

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
