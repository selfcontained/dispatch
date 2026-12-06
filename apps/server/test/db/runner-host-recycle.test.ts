import { defaultRunnerId } from "../helpers/runner-host-public.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import {
  applied,
  RunnerCallError,
  type clientMessage,
  type Infer,
} from "@dispatch/runner-protocol/contract";
import { AgentManager } from "../helpers/agent-manager.js";
import { startInProcessCheckoutRunner } from "../helpers/inprocess-checkout-runner.js";
import { fakeSessionHost } from "../helpers/fake-session-host.js";
import { type EnrolledFixture as RemoteRunnerService } from "../helpers/runner-host-public.js";
import { runTestMigrations, setupTestDb, teardownTestDb } from "./setup.js";
type ClientMessage = Infer<typeof clientMessage>;

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  fatal() {},
  trace() {},
  child: () => logger,
} as unknown as FastifyBaseLogger;

const update = {
  runnerId: "r1",
  attemptId: "11111111-1111-4111-8111-111111111111",
  revision: "b".repeat(40),
  sha256: "c".repeat(64),
};
const oldRevision = "a".repeat(40);
let pool: Pool;

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
});
afterAll(async () => {
  await teardownTestDb();
});

/**
 * The recycler's periodic rescan would cover for a first pass, or a pass on
 * settlement, that did nothing; only tests that need it keep it.
 */
async function fixture({ periodicRescan = false } = {}) {
  const directory = mkdtempSync("/tmp/dr-recycle-");
  const state = path.join(directory, "s");
  vi.useFakeTimers({
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
  const core = await startInProcessCheckoutRunner();
  const hosts = new Map<string, ReturnType<typeof fakeSessionHost>>();
  const localIds = new Set<string>();
  const launches = new Map<string, Array<string | null>>();
  const hostInstances = new Map<string, string>();
  const commands: Array<{ id: string; message: ClientMessage }> = [];
  const offeredSupport = new Set<string>();
  const holdReply = new Map<string, Promise<void>>();
  const holdStop = new Map<string, Promise<void>>();
  const holdReplay = new Map<string, Promise<void>>();
  const wrongSession = new Set<string>();
  const welcomedReplacement = new Set<string>();
  const replayBlocked = new Set<string>();
  const order: Array<{ id: string; type: string; instance: string }> = [];
  const record = (
    id: string,
    type: string,
    instance = hostInstances.get(id)!
  ) => {
    order.push({ id, type, instance });
    changed();
  };
  const swapping = new Set<string>();
  let online = true;
  const closing = Promise.withResolvers<void>();
  let closed = false;
  const waiting = new Set<() => void>();
  const changed = () => {
    for (const check of waiting) check();
  };
  /**
   * Resolves when the fixture sees `check` become true, with no deadline
   * but the test's.
   */
  function reached(check: () => boolean) {
    return new Promise<void>((resolve, reject) => {
      const look = () => {
        if (closed) reject(new Error(`closed before ${check}`));
        else if (check()) resolve();
        else return;
        waiting.delete(look);
      };
      waiting.add(look);
      look();
    });
  }
  const unlessClosing = (gate?: Promise<void>) =>
    gate && Promise.race([gate, closing.promise]);

  const checkout = (id: string) => path.join(directory, "w", id);
  const host = (id: string) => {
    const h = hosts.get(id);
    if (!h)
      throw new RunnerCallError({
        code: "not_found",
        message: "No scripted host",
      });
    return h;
  };
  core.fixture.on("session.launch", async (input) => {
    const id = String(input.session);
    const previous = hosts.get(id);
    previous?.close();
    const attempts = launches.get(id) ?? [];
    if (!localIds.has(id)) {
      attempts.push(input.resume ?? null);
      launches.set(id, attempts);
    }
    const h = fakeSessionHost(id, () => Date.now());
    const instance = randomUUID();
    h.snapshot.hostInstanceId = instance;
    h.snapshot.journalId = randomUUID();
    h.snapshot.sessionId =
      !localIds.has(id) && attempts.length > 1 && wrongSession.has(id)
        ? "different-session"
        : (input.resume ?? "sess_1");
    h.snapshot.hostBuild = {
      version: "1.7.28",
      revision: attempts.length <= 1 ? oldRevision : update.revision,
    };
    if (!offeredSupport.has(id)) delete h.snapshot.quiesceSupported;
    hostInstances.set(id, instance);
    hosts.set(id, h);
    const released = new WeakSet<object>();
    h.controls.outbound = (message) => {
      commands.push({ id, message });
      record(id, `out:${message.type}`, instance);
    };
    h.controls.inbound = (message) => {
      if (message.type === "welcome" && attempts.length > 1 && message.running)
        welcomedReplacement.add(id);
      const gate =
        message.type === "quiesce_result"
          ? holdReply.get(id)
          : message.type === "replay_complete"
            ? holdReplay.get(id)
            : undefined;
      if (gate && !released.has(message)) {
        released.add(message);
        if (message.type === "replay_complete") replayBlocked.add(id);
        changed();
        void unlessClosing(gate)!.then(() => h.send(message));
        return false;
      }
      record(id, `in:${message.type}`, instance);
    };
    h.controls.onPrompt = (message) => {
      if (message.journalId) h.receipts.set(message.id, "accepted");
      h.send({ type: "prompt_accepted", id: message.id });
      h.start(message);
      h.event({
        type: "message_chunk",
        stream: "assistant",
        part: {
          type: "text",
          text: `${h.snapshot.sessionId}: ${message.text}`,
        },
      });
      if (!message.text.includes("hold-until-signal")) h.settle();
    };
    changed();
    return applied(await h.session.call("session.launch", input));
  });
  core.fixture.on(
    "session.alive",
    async ({ session }) =>
      hosts
        .get(String(session))
        ?.session.call("session.alive", { session }) ?? { state: "gone" }
  );
  core.fixture.on("session.list", async () => ({
    sessions: (
      await Promise.all(
        [...hosts.values()].map((h) =>
          h.session.call("session.list", { owner: null })
        )
      )
    ).flatMap((reply) => reply.sessions),
  }));
  core.fixture.on("session.stop", async (input) => {
    const id = String(input.session);
    swapping.add(id);
    changed();
    await unlessClosing(holdStop.get(id));
    return applied(await host(id).session.call("session.stop", input));
  });
  core.fixture.on("session.logs", async () => ({ text: "" }));
  core.fixture.on("session.discard", async (input) => {
    const h = hosts.get(String(input.session));
    return h ? applied(await h.session.call("session.discard", input)) : {};
  });
  core.fixture.stream("session.attach", (input) =>
    host(String(input.session)).session.openStream("session.attach", input)
  );

  const remote = {
    runnerDescriptions: () => [
      {
        runnerId: "r1",
        displayName: "r1",
        build: { version: "fixture" },
        protocol: 1,
        engines: [],
        capabilities: { sessionEvents: { version: 1, adapters: {} } },
      },
    ],
    available: () => true,
    originFor: () => "https://example.test",
    connectionEpoch: () => (online ? 1 : undefined),
    lastConnectionEpoch: () => 1,
    permitsAgentMcp: () => true,
    selfUpdate: () =>
      online
        ? {
            advert: {
              revision: update.revision,
              installedSha256: update.sha256,
            },
          }
        : undefined,
    call: (_runner, ...args) => core.session.call(...args),
    openStream: (_runner, ...args) => core.session.openStream(...args),
  } satisfies Partial<RemoteRunnerService>;
  const config = {
    host: "127.0.0.1",
    port: 51800,
    databaseUrl: "",
    authToken: "test",
    filesRoot: path.join(directory, "files"),
    dispatchBinDir: path.join(directory, "bin"),
    claudeBin: "/bin/echo",
    codexBin: null,
    opencodeBin: "/bin/echo",
    agentStateRoot: state,
    agentRuntime: "acp",
    acpAdapter: { bin: "unused-in-process" },
    tls: null,
  } satisfies ConstructorParameters<typeof AgentManager>[2];
  const manager = new AgentManager(pool, logger, config, {
    remote: remote as unknown as RemoteRunnerService,
  });
  manager.attachLocalRunner(() => (closed ? undefined : core.session));
  manager.onAgentUpdated(changed);
  manager["runtime"].onEvent(changed);
  const recycler = manager["hostRecycler"];
  const scan = recycler["scan"].bind(recycler);
  recycler["scan"] = (run) => {
    scan(run);
    if (!periodicRescan) clearTimeout(run.timer);
    // Join the actual promise AFTER the recycler counts and removes it.
    for (const pending of recycler["restarts"].get("r1") ?? [])
      void pending.then(changed, changed);
  };
  const passesSettled = async () => {
    while (recycler["restarts"].get("r1")?.size)
      await Promise.all(recycler["restarts"].get("r1") ?? []);
  };
  let closure: Promise<void> | undefined;
  const close = () => (closure ??= teardown());
  async function teardown() {
    closed = true;
    closing.resolve();
    changed();
    try {
      await manager.settleRunnerHostRecycling("r1");
      for (const id of localIds) await manager.stopAgent(id, { force: true });
    } finally {
      for (const h of hosts.values()) h.close();
      await core.stop();
      rmSync(directory, { recursive: true, force: true });
      vi.useRealTimers();
    }
  }
  // Also when the test times out before it reaches its own close.
  onTestFinished(close);
  return {
    manager,
    reached,
    close,
    launches,
    hostInstances,
    replayBlocked,
    order,
    record,
    passesSettled,
    advance: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    settle(id: string) {
      host(id).settle();
    },
    commands,
    swapping,
    holdStop,
    holdReply,
    holdReplay,
    wrongSession,
    welcomedReplacement,
    checkout,
    offline: () => {
      online = false;
    },
    async start(
      id: string,
      options: { parent?: string; legacy?: boolean; local?: boolean } = {}
    ) {
      const cwd = checkout(id);
      if (options.local) {
        localIds.add(id);
        mkdirSync(cwd, { recursive: true });
      }
      if (!options.legacy) offeredSupport.add(id);
      await pool.query(
        `INSERT INTO agents (id, name, type, status, cwd, parent_agent_id, worktree_path, runner_id)
         VALUES ($1, $1, 'claude', 'stopped', $2, $3, $4, $5)`,
        [
          id,
          cwd,
          options.parent ?? null,
          options.local ? cwd : null,
          options.local ? defaultRunnerId() : "r1",
        ]
      );
      mkdirSync(cwd, { recursive: true });
      await core.importAgents([
        { id, cwd, worktreePath: options.local ? cwd : null },
      ]);
      expect((await manager.startAgent(id)).status).toBe("running");
    },
  };
}

it("rolls idle hosts independently, preserves the queue and session, and leaves legacy and local hosts serving", async () => {
  // A settlement during a pass in flight is picked up by the rescan.
  const f = await fixture({ periodicRescan: true });
  const busy = "agt_recycle_busy";
  const idle = "agt_recycle_idle";
  const legacy = "agt_recycle_legacy";
  const local = "agt_recycle_local";
  const stop = Promise.withResolvers<void>();
  const replay = Promise.withResolvers<void>();
  const busyReply = Promise.withResolvers<void>();
  try {
    await f.start(busy);
    await f.start(idle);
    await f.start(legacy, { legacy: true });
    await f.start(local, { local: true });
    const oldInstance = f.hostInstances.get(busy);
    const localInstance = f.hostInstances.get(local)!;
    expect(oldInstance).toEqual(expect.any(String));
    expect(localInstance).toEqual(expect.any(String));
    const before = (await f.manager.getAgent(idle))!;
    const cancelSchedules = vi.fn(async () => {});
    f.manager.attachScheduleCancellation(cancelSchedules);
    const {
      rows: [{ host_journal_id: oldJournal }],
    } = await pool.query("SELECT host_journal_id FROM agents WHERE id = $1", [
      idle,
    ]);
    const active = f.manager.promptAgent(busy, "hold-until-signal");
    await active.accepted;
    // Keep the busy probe in flight through settlement, so only the periodic
    // rescan (not the settlement nudge) can make it eligible again.
    f.holdReply.set(busy, busyReply.promise);
    f.holdStop.set(idle, stop.promise);
    f.manager.startRunnerHostRecycling(update);
    expect(f.manager.runnerHostRecycleProgress("r1")).toEqual({
      oldBuild: 3,
      recycled: 0,
      waiting: 1,
    });
    await f.reached(() => f.swapping.has(idle));
    expect(f.hostInstances.get(busy)).toBe(oldInstance);
    expect(f.launches.get(busy)).toEqual([null]);
    expect(await f.manager.getTerminalAccess(idle)).toEqual({ mode: "live" });
    const submitGap = vi.fn(async () => {
      f.record(idle, "beforeSubmit");
      return true;
    });
    const gap = f.manager.promptAgent(idle, "reply during restart", undefined, {
      beforeSubmit: submitGap,
    });
    await f.manager.promptAgent(local, "local continues").settled;
    expect(f.hostInstances.get(local)).toBe(localInstance);
    expect(f.launches.has(local)).toBe(false);
    expect(
      f.commands.some(
        ({ id, message }) => id === idle && message.type === "prompt"
      )
    ).toBe(false);

    f.holdReplay.set(idle, replay.promise);
    stop.resolve();
    await f.reached(() => f.welcomedReplacement.has(idle));
    await f.reached(() => f.replayBlocked.has(idle));
    expect(submitGap).not.toHaveBeenCalled();
    expect(f.manager.runnerHostRecycleProgress("r1")?.recycled).toBe(0);
    expect(
      f.commands.some(
        ({ id, message }) => id === idle && message.type === "prompt"
      )
    ).toBe(false);
    replay.resolve();
    await gap.accepted;
    await gap.settled;
    const idleReplay = f.order.findIndex(
      (event) =>
        event.id === idle &&
        event.type === "in:replay_complete" &&
        event.instance === f.hostInstances.get(idle)
    );
    expect(idleReplay).toBeGreaterThanOrEqual(0);
    expect(
      f.order.findIndex(
        (event) => event.id === idle && event.type === "beforeSubmit"
      )
    ).toBeGreaterThan(idleReplay);
    expect(f.launches.get(idle)).toEqual([null, before.cliSessionId]);
    expect((await f.manager.getAgent(idle))?.cliSessionId).toBe(
      before.cliSessionId
    );
    const changed = await pool.query(
      "SELECT host_journal_id FROM agents WHERE id = $1",
      [idle]
    );
    expect(oldJournal).toBeTruthy();
    expect(changed.rows[0]?.host_journal_id).not.toBe(oldJournal);
    expect(
      f.commands.filter(
        ({ id, message }) => id === idle && message.type === "prompt"
      )
    ).toHaveLength(1);

    f.settle(busy);
    await active.settled;
    await f.manager["runtime"].runnerTurn?.(busy);
    busyReply.resolve();
    await f.passesSettled();
    await f.advance(1_000);
    expect(f.hostInstances.get(busy)).toBe(oldInstance);
    await f.advance(4_000);
    await f.reached(
      () => f.manager.runnerHostRecycleProgress("r1")?.recycled === 2
    );
    expect(f.manager.runnerHostRecycleProgress("r1")).toEqual({
      oldBuild: 1,
      recycled: 2,
      waiting: 1,
    });
    expect(f.hostInstances.get(busy)).not.toBe(oldInstance);
    expect(f.launches.get(busy)).toEqual([null, "sess_1"]);
    await f.manager.promptAgent(busy, "continue this conversation").settled;
    expect(f.launches.get(legacy)).toEqual([null]);
    expect(cancelSchedules).not.toHaveBeenCalled();
    expect(
      f.commands.some(
        ({ id, message }) => id === legacy && message.type === "quiesce"
      )
    ).toBe(false);
  } finally {
    stop.resolve();
    replay.resolve();
    busyReply.resolve();
    await f.close();
  }
});

it("delivers a child's awaited reply once to the original parent session before recycling", async () => {
  // Nothing signals a child's stop: the rescan finds the parent eligible.
  const f = await fixture({ periodicRescan: true });
  const parent = "agt_waiting_parent";
  const child = "agt_reply_child";
  try {
    await f.start(parent);
    await f.start(child, { parent, legacy: true });
    const instance = f.hostInstances.get(parent);
    f.manager.startRunnerHostRecycling(update);
    await f.reached(() =>
      f.commands.some(
        ({ id, message }) => id === parent && message.type === "release_quiesce"
      )
    );
    await f.passesSettled();
    expect(f.hostInstances.get(parent)).toBe(instance);
    const reply = f.manager.promptAgent(parent, "child result", {
      source: "chat",
      chatMessageId: randomUUID(),
      awaited: true,
    });
    await reply.accepted;
    await reply.settled;
    await f.manager["runtime"].runnerTurn?.(parent);
    await f.advance(1_000);
    await f.passesSettled();
    expect(f.hostInstances.get(parent)).toBe(instance);
    await f.manager.stopAgent(child);
    await f.advance(5_000);
    await f.reached(
      () => f.manager.runnerHostRecycleProgress("r1")?.recycled === 1
    );
    expect(f.launches.get(parent)).toEqual([null, "sess_1"]);
    expect(
      f.commands.filter(
        ({ id, message }) =>
          id === parent &&
          message.type === "prompt" &&
          message.text.includes("child result")
      )
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it.each(["stop", "archive", "revoke", "cancel"] as const)(
  "%s wins during the lifecycle-locked eligibility check",
  async (action) => {
    const f = await fixture();
    const id = `agt_recycle_${action}`;
    const checking = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    try {
      await f.start(id);
      const getAgent = f.manager.getAgent.bind(f.manager);
      vi.spyOn(f.manager, "getAgent").mockImplementationOnce(
        async (agentId) => {
          checking.resolve();
          await proceed.promise;
          return getAgent(agentId);
        }
      );
      f.manager.startRunnerHostRecycling(update);
      await checking.promise;
      const terminal =
        action === "stop"
          ? f.manager.stopAgent(id)
          : action === "archive"
            ? f.manager.beginArchive(id)
            : undefined;
      if (action === "revoke") f.offline();
      if (action === "cancel") f.manager.stopRunnerHostRecycling("r1");
      proceed.resolve();
      const result = await terminal;
      if (action === "stop") expect(result?.status).toBe("stopped");
      if (action === "archive") expect(result?.status).toBe("archiving");
      if (action !== "stop")
        await f.reached(() =>
          f.commands.some(
            (entry) =>
              entry.id === id && entry.message.type === "release_quiesce"
          )
        );
      expect(f.launches.get(id)).toEqual([null]);
      expect(
        f.commands.some(
          (entry) => entry.id === id && entry.message.type === "shutdown"
        )
      ).toBe(false);
    } finally {
      proceed.resolve();
      await f.close();
    }
  }
);

it("does not hand queued work to a host that resumes a different session", async () => {
  const f = await fixture();
  const id = "agt_recycle_wrong_session";
  const stop = Promise.withResolvers<void>();
  try {
    await f.start(id);
    f.wrongSession.add(id);
    f.holdStop.set(id, stop.promise);
    f.manager.startRunnerHostRecycling(update);
    await f.reached(() => f.swapping.has(id));
    const queued = f.manager.promptAgent(id, "only for the previous session");
    const rejected = expect(queued.accepted).rejects.toThrow("before delivery");
    stop.resolve();
    await rejected;
    await f.manager.settleRunnerHostRecycling("r1");
    expect(await f.manager.getAgent(id)).toMatchObject({
      status: "error",
      cliSessionId: "sess_1",
    });
    expect(
      f.commands.some(
        (entry) => entry.id === id && entry.message.type === "prompt"
      )
    ).toBe(false);
  } finally {
    stop.resolve();
    await f.close();
  }
});

it("does not acquire a lease across an in-flight delivery or send around an acquired hold", async () => {
  const f = await fixture();
  const preparing = Promise.withResolvers<void>();
  const submit = Promise.withResolvers<boolean>();
  const lease = Promise.withResolvers<void>();
  const id = "agt_recycle_pickup_race";
  try {
    await f.start(id);
    const active = f.manager.promptAgent(id, "hold-until-signal", undefined, {
      async beforeSubmit() {
        preparing.resolve();
        return submit.promise;
      },
    });
    await preparing.promise;
    f.manager.startRunnerHostRecycling(update);
    await f.reached(
      () => f.manager.runnerHostRecycleProgress("r1")?.waiting === 1
    );
    expect(f.manager.runnerHostRecycleProgress("r1")).toEqual({
      oldBuild: 1,
      recycled: 0,
      waiting: 1,
    });
    expect(
      f.commands.some(
        (entry) => entry.id === id && entry.message.type === "quiesce"
      )
    ).toBe(false);
    submit.resolve(true);
    await active.accepted;
    f.holdReply.set(id, lease.promise);
    f.settle(id);
    await active.settled;
    await f.manager["runtime"].runnerTurn?.(id);
    await f.passesSettled();
    await f.advance(1_000);
    await f.reached(() =>
      f.commands.some(
        (entry) => entry.id === id && entry.message.type === "quiesce"
      )
    );
    const submitted = vi.fn(async () => {
      f.record(id, "beforeSubmit");
      return true;
    });
    const queued = f.manager.promptAgent(id, "send to replacement", undefined, {
      beforeSubmit: submitted,
    });
    expect(submitted).not.toHaveBeenCalled();
    lease.resolve();
    await queued.settled;
    expect(submitted).toHaveBeenCalledOnce();
    const replay = f.order.findIndex(
      (event) =>
        event.id === id &&
        event.type === "in:replay_complete" &&
        event.instance === f.hostInstances.get(id)
    );
    expect(replay).toBeGreaterThanOrEqual(0);
    expect(
      f.order.findIndex(
        (event) => event.id === id && event.type === "beforeSubmit"
      )
    ).toBeGreaterThan(replay);
    expect(f.launches.get(id)).toEqual([null, "sess_1"]);
    expect(
      f.commands.filter(
        (entry) => entry.id === id && entry.message.type === "prompt"
      )
    ).toHaveLength(2);
  } finally {
    submit.resolve(false);
    lease.resolve();
    await f.close();
  }
});

it.each(["stop", "archive"] as const)(
  "%s prevents a replacement after the old host accepted shutdown",
  async (action) => {
    const f = await fixture();
    const id = `agt_recycle_after_commit_${action}`;
    const cleanup = Promise.withResolvers<void>();
    try {
      await f.start(id);
      f.holdStop.set(id, cleanup.promise);
      f.manager.startRunnerHostRecycling(update);
      await f.reached(() => f.swapping.has(id));
      const terminal =
        action === "stop"
          ? f.manager.stopAgent(id)
          : f.manager.beginArchive(id);
      cleanup.resolve();
      expect((await terminal).status).toBe(
        action === "stop" ? "stopped" : "archiving"
      );
      expect(f.launches.get(id)).toEqual([null]);
    } finally {
      cleanup.resolve();
      await f.close();
    }
  }
);

it("logs a concrete runtime refusal once until its reason changes", async () => {
  const f = await fixture();
  const info = vi.spyOn(logger, "info");
  const runtime = f.manager["runtime"];
  const original = runtime.holdForRecycle;
  try {
    await f.start("agt_recycle_diagnostic");
    const host = runtime.runnerHosts?.("r1")[0];
    if (!host) throw new Error("No attached host");
    runtime.holdForRecycle = (_runner, _host, _epoch, refused) => {
      refused?.("delivery_in_progress");
      return null;
    };
    for (let i = 0; i < 2; i++)
      expect(
        await f.manager["recycleRunnerHost"](update, host, () => true)
      ).toBe(false);
    const entries = info.mock.calls.filter(
      ([fields]) =>
        typeof fields === "object" &&
        fields !== null &&
        "reason" in fields &&
        fields.reason === "delivery_in_progress"
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.[0]).toMatchObject({
      runnerId: "r1",
      agentId: host.agentId,
      attemptId: update.attemptId,
      reason: "delivery_in_progress",
    });
  } finally {
    runtime.holdForRecycle = original;
    info.mockRestore();
    await f.close();
  }
});
