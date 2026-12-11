import "../setup-runner-identity.js";
import Fastify from "fastify";
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  ARCHIVE_CLEANUP_BACKOFF_MS,
  ARCHIVE_CLEANUP_MAX_ATTEMPTS,
  ArchiveCleanupRunner,
  recordPendingArchiveCleanup,
  type ArchiveCleanupClock,
} from "../../src/agents/archive-cleanup.js";
import { observedCoOwner } from "../../src/agents/archive-policy.js";
import type { AgentRecord } from "../../src/agents/types.js";
import { registerActivityHistoryRoutes } from "../../src/routes/activity/history-routes.js";
import {
  defaultRunnerId,
  placementForRunner,
  runnerDirectory,
} from "../helpers/runner-host-public.js";
import { runTestMigrations, setupTestDb, teardownTestDb } from "./setup.js";

const noopLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  fatal: vi.fn(),
  trace: vi.fn(),
  silent: vi.fn(),
  level: "silent",
  child: () => noopLogger,
} as unknown as FastifyBaseLogger;

type FakeTimer = {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
};

function createFakeClock(startIso = "2026-12-09T12:00:00.000Z") {
  let currentMs = new Date(startIso).getTime();
  let nextId = 1;
  const timers: FakeTimer[] = [];

  const clock: ArchiveCleanupClock = {
    now: () => new Date(currentMs),
    setTimeout: (fn, ms) => {
      const entry: FakeTimer = {
        id: nextId++,
        at: currentMs + ms,
        fn,
        cleared: false,
      };
      timers.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle) => {
      const id = handle as unknown as number;
      const found = timers.find((t) => t.id === id);
      if (found) found.cleared = true;
    },
  };

  return {
    clock,
    nowMs: () => currentMs,
    activeTimers: () => timers.filter((t) => !t.cleared),
    advanceBy: (ms: number) => {
      currentMs += ms;
      const due = timers.filter((t) => !t.cleared && t.at <= currentMs);
      for (const entry of due) {
        entry.cleared = true;
        entry.fn();
      }
    },
  };
}

function makeArchivedAgent(
  id: string,
  overrides: Partial<AgentRecord> = {}
): AgentRecord {
  const now = new Date("2026-12-09T12:00:00.000Z").toISOString();
  return {
    id,
    name: `Agent ${id}`,
    type: "claude",
    role: "standard",
    status: "archiving",
    cwd: `/tmp/wt-${id}`,
    placement: placementForRunner(defaultRunnerId()),
    launchCwd: "/tmp/repo",
    worktreePath: `/tmp/wt-${id}`,
    worktreeBranch: `branch-${id}`,
    workspacePath: null,
    workspaceBaseBranch: null,
    simulatorUdid: null,
    filesDir: `/tmp/files/${id}`,
    agentArgs: [],
    requestedModel: null,
    requestedEffort: null,
    model: null,
    effort: null,
    fullAccess: false,
    setupPhase: null,
    archivePhase: null,
    archiveCleanupMode: "auto",
    lastError: null,
    activity: "stopped",
    currentTurn: null,
    gitContext: null,
    gitContextStale: false,
    gitContextUpdatedAt: null,
    persona: null,
    parentAgentId: null,
    launchedByAgentId: null,
    personaContext: null,
    reviewAgentType: null,
    baseBranch: "main",
    templateId: null,
    projectId: null,
    jobRun: null,
    cliSessionId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeRunnerDir(
  options: {
    ready?: boolean;
    observe?: () => Promise<unknown>;
  } = {}
) {
  const ready = options.ready ?? true;
  const fakeRunner = {
    connection: { state: ready ? ("ready" as const) : ("offline" as const) },
    call: vi.fn(async (op: string) => {
      if (op === "workspace.observe") {
        if (options.observe) return options.observe();
        return {
          ownership: "owned",
          owner: "agt_1",
          borrowers: [],
          checkout: {
            path: "/tmp/wt-agt_1",
            branch: "branch-agt_1",
            stateId: "0".repeat(64),
            unmerged: false,
            changedFiles: [],
            uncommittedFiles: [],
          },
        };
      }
      return {};
    }),
  };
  const base = runnerDirectory({});
  const dir = Object.assign(base, {
    for: () => fakeRunner as never,
    bind: () => dir as never,
    fakeRunner,
  });
  return dir;
}

let pool: Pool;

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
}, 60_000);

afterAll(async () => {
  await teardownTestDb();
});

beforeEach(async () => {
  await pool.query("DELETE FROM pending_archive_cleanups");
  await pool.query("DELETE FROM agents");
});

async function insertArchivedAgentRow(
  id: string,
  overrides: {
    name?: string;
    cwd?: string;
    worktreePath?: string | null;
    runnerId?: string;
    parentAgentId?: string | null;
    archiveCleanupMode?: string;
  } = {}
) {
  await pool.query(
    `INSERT INTO agents (
       id, name, type, role, status, cwd, worktree_path, runner_id,
       parent_agent_id, archive_cleanup_mode, runner_cleanup_pending, deleted_at
     )
     VALUES ($1, $2, 'claude', 'standard', 'archiving', $3, $4, $5, $6, $7, true, NOW())`,
    [
      id,
      overrides.name ?? `Agent ${id}`,
      overrides.cwd ?? `/tmp/wt-${id}`,
      overrides.worktreePath !== undefined
        ? overrides.worktreePath
        : `/tmp/wt-${id}`,
      overrides.runnerId ?? defaultRunnerId(),
      overrides.parentAgentId ?? null,
      overrides.archiveCleanupMode ?? "auto",
    ]
  );
}

describe("durable archive cleanup retries", () => {
  it("retries with bounded exponential backoff and releases checkout on success", async () => {
    const fakeClock = createFakeClock();
    const agent = makeArchivedAgent("agt_retry");
    await insertArchivedAgentRow(agent.id);

    await recordPendingArchiveCleanup(pool, {
      agentId: agent.id,
      hook: "archive",
      command: ["./bin/dispatch-dev", "down", "--wipe"],
      cwd: agent.worktreePath!,
      runnerId: defaultRunnerId(),
      checkoutPhase: null,
      error: "volume is in use",
      now: fakeClock.clock.now,
    });

    const finishedCheckouts: string[] = [];
    const changed: string[] = [];
    const cleared: string[] = [];
    let callCount = 0;

    const runHook = vi.fn(async (_name, _agent, _logger, runners) => {
      callCount += 1;
      runners.onArchiveHookAttempt?.({
        command: ["./bin/dispatch-dev", "down", "--wipe"],
        cwd: agent.worktreePath!,
        checkout: "launch",
      });
      if (callCount < 2) {
        throw new Error(`still busy #${callCount}`);
      }
    });

    const runnerDir = makeRunnerDir({ ready: true });
    const scheduler = new ArchiveCleanupRunner({
      pool,
      logger: noopLogger,
      runners: () => runnerDir as never,
      getArchivedAgent: async (id) => (id === agent.id ? agent : null),
      finishArchivedCheckout: async (id) => {
        finishedCheckouts.push(id);
      },
      onChanged: (id) => changed.push(id),
      onCleared: (id) => cleared.push(id),
      clock: fakeClock.clock,
      runHook: runHook as never,
    });

    // Startup arms the timer for 30s (not yet due).
    await scheduler.start();
    expect(callCount).toBe(0);
    expect(fakeClock.activeTimers()).toHaveLength(1);

    // Advance 30s -> attempt 2 runs and fails; next backoff is 60s.
    fakeClock.advanceBy(ARCHIVE_CLEANUP_BACKOFF_MS[0]);
    await scheduler.drain();
    expect(callCount).toBe(1);
    const afterAttempt2 = (
      await pool.query(
        "SELECT status, attempts, last_error, next_retry_at FROM pending_archive_cleanups WHERE agent_id = $1",
        [agent.id]
      )
    ).rows[0];
    expect(afterAttempt2.status).toBe("pending");
    expect(afterAttempt2.attempts).toBe(2);
    expect(afterAttempt2.last_error).toBe("still busy #1");
    expect(new Date(afterAttempt2.next_retry_at).getTime()).toBe(
      fakeClock.nowMs() + ARCHIVE_CLEANUP_BACKOFF_MS[1]
    );
    expect(finishedCheckouts).toEqual([]);

    // Advance 60s -> attempt 3 succeeds -> row deleted and checkout released!
    fakeClock.advanceBy(ARCHIVE_CLEANUP_BACKOFF_MS[1]);
    await scheduler.drain();
    expect(callCount).toBe(2);
    const remaining = await pool.query(
      "SELECT * FROM pending_archive_cleanups WHERE agent_id = $1",
      [agent.id]
    );
    expect(remaining.rowCount).toBe(0);
    expect(finishedCheckouts).toEqual([agent.id]);
    expect(cleared).toEqual([agent.id]);
    expect(
      changed.filter((id) => id === agent.id).length
    ).toBeGreaterThanOrEqual(2);
    expect(fakeClock.activeTimers()).toHaveLength(0);
    scheduler.stop();
  });

  it("retains the durable record until worktree release succeeds", async () => {
    const agent = makeArchivedAgent("agt_release_failure");
    await insertArchivedAgentRow(agent.id);
    await recordPendingArchiveCleanup(pool, {
      agentId: agent.id,
      hook: "archive",
      command: ["true"],
      cwd: agent.worktreePath!,
      runnerId: defaultRunnerId(),
      checkoutPhase: null,
      error: "hook failed",
    });
    const scheduler = new ArchiveCleanupRunner({
      pool,
      logger: noopLogger,
      runners: () => makeRunnerDir({ ready: true }) as never,
      getArchivedAgent: async () => agent,
      finishArchivedCheckout: async () => {
        throw new Error("release unavailable");
      },
      onChanged: vi.fn(),
      runHook: vi.fn(async () => {}),
    });
    await scheduler.attemptOne(agent.id);
    const row = (
      await pool.query(
        "SELECT status, attempts, last_error FROM pending_archive_cleanups WHERE agent_id = $1",
        [agent.id]
      )
    ).rows[0];
    expect(row).toMatchObject({
      status: "pending",
      attempts: 2,
      last_error: "release unavailable",
    });
    await expect(scheduler.discard(agent.id)).rejects.toMatchObject({
      statusCode: 409,
    });
    await pool.query(
      "UPDATE pending_archive_cleanups SET status = 'failed' WHERE agent_id = $1",
      [agent.id]
    );
    await expect(scheduler.discard(agent.id)).rejects.toThrow(
      "release unavailable"
    );
    expect(
      (
        await pool.query(
          "SELECT 1 FROM pending_archive_cleanups WHERE agent_id = $1",
          [agent.id]
        )
      ).rowCount
    ).toBe(1);
    scheduler.stop();
  });

  it("stops automatic retries at the bound and keeps the record as failed until manual retry or discard", async () => {
    const fakeClock = createFakeClock();
    const agent = makeArchivedAgent("agt_bound");
    await insertArchivedAgentRow(agent.id);

    await recordPendingArchiveCleanup(pool, {
      agentId: agent.id,
      hook: "archive",
      command: ["./bin/dispatch-dev", "down", "--wipe"],
      cwd: agent.worktreePath!,
      runnerId: defaultRunnerId(),
      checkoutPhase: null,
      error: "docker volume busy",
      now: fakeClock.clock.now,
    });

    const finishedCheckouts: string[] = [];
    let shouldFail = true;
    const runHook = vi.fn(async (_name, _agent, _logger, runners) => {
      runners.onArchiveHookAttempt?.({
        command: ["./bin/dispatch-dev", "down", "--wipe"],
        cwd: agent.worktreePath!,
        checkout: "launch",
      });
      if (shouldFail) throw new Error("docker volume busy");
    });

    const runnerDir = makeRunnerDir({ ready: true });
    const scheduler = new ArchiveCleanupRunner({
      pool,
      logger: noopLogger,
      runners: () => runnerDir as never,
      getArchivedAgent: async (id) => (id === agent.id ? agent : null),
      finishArchivedCheckout: async (id) => {
        finishedCheckouts.push(id);
      },
      onChanged: vi.fn(),
      clock: fakeClock.clock,
      runHook: runHook as never,
    });

    await scheduler.start();
    // Drive all 5 remaining scheduled retries (attempts 2..6).
    for (const delay of ARCHIVE_CLEANUP_BACKOFF_MS) {
      fakeClock.advanceBy(delay);
      await scheduler.drain();
    }

    const row = (
      await pool.query(
        "SELECT status, attempts, next_retry_at, last_error FROM pending_archive_cleanups WHERE agent_id = $1",
        [agent.id]
      )
    ).rows[0];
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(ARCHIVE_CLEANUP_MAX_ATTEMPTS);
    expect(row.next_retry_at).toBeNull();
    expect(row.last_error).toBe("docker volume busy");
    expect(finishedCheckouts).toEqual([]);
    expect(fakeClock.activeTimers()).toHaveLength(0);

    // Manual Retry works once the underlying issue is fixed.
    shouldFail = false;
    const retried = await scheduler.retryNow(agent.id);
    expect(retried.status).toBe("pending");
    await scheduler.drain();
    expect(finishedCheckouts).toEqual([agent.id]);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM pending_archive_cleanups WHERE agent_id = $1",
          [agent.id]
        )
      ).rowCount
    ).toBe(0);
    scheduler.stop();
  });

  it("waits for hold release without consuming attempts when the ready runner fences cleanup", async () => {
    const agent = makeArchivedAgent("agt_fenced");
    await insertArchivedAgentRow(agent.id);
    await recordPendingArchiveCleanup(pool, {
      agentId: agent.id,
      hook: "archive",
      command: ["true"],
      cwd: agent.cwd,
      runnerId: defaultRunnerId(),
      checkoutPhase: null,
      error: "initial",
    });
    const runHook = vi
      .fn()
      .mockRejectedValueOnce(
        new RunnerCallError({ code: "fenced", message: "updating" })
      )
      .mockResolvedValue(undefined);
    const finish = vi.fn(async () => {});
    const scheduler = new ArchiveCleanupRunner({
      pool,
      logger: noopLogger,
      runners: () => makeRunnerDir({ ready: true }) as never,
      getArchivedAgent: async () => agent,
      finishArchivedCheckout: finish,
      onChanged: vi.fn(),
      runHook,
    });
    await scheduler.attemptOne(agent.id);
    expect(
      (
        await pool.query(
          "SELECT attempts, next_retry_at FROM pending_archive_cleanups WHERE agent_id=$1",
          [agent.id]
        )
      ).rows[0]
    ).toMatchObject({ attempts: 1, next_retry_at: null });
    await scheduler.onRunnerReady();
    expect(finish).toHaveBeenCalledOnce();
    scheduler.stop();
  });

  it("does not burn attempts while runner is offline and runs immediately on runner reconnect", async () => {
    const fakeClock = createFakeClock();
    const runnerId = "remote-mac-1";
    const agent = makeArchivedAgent("agt_remote", {
      placement: placementForRunner(runnerId),
    });
    await insertArchivedAgentRow(agent.id, { runnerId });

    await recordPendingArchiveCleanup(pool, {
      agentId: agent.id,
      hook: "archive",
      command: null,
      cwd: agent.worktreePath!,
      runnerId,
      checkoutPhase: null,
      error: "runner offline",
      unavailable: true,
      now: fakeClock.clock.now,
    });

    let runnerOnline = false;
    const finishedCheckouts: string[] = [];
    const runHook = vi.fn(async () => {
      if (!runnerOnline) {
        throw new RunnerCallError({
          code: "unavailable",
          message: "runner offline",
        });
      }
    });

    const scheduler = new ArchiveCleanupRunner({
      pool,
      logger: noopLogger,
      runners: () => makeRunnerDir({ ready: runnerOnline }) as never,
      getArchivedAgent: async (id) => (id === agent.id ? agent : null),
      finishArchivedCheckout: async (id) => {
        finishedCheckouts.push(id);
      },
      onChanged: vi.fn(),
      clock: fakeClock.clock,
      runHook: runHook as never,
    });

    await scheduler.start();
    expect(runHook).not.toHaveBeenCalled();
    const stillWaiting = (
      await pool.query(
        "SELECT status, attempts, next_retry_at FROM pending_archive_cleanups WHERE agent_id = $1",
        [agent.id]
      )
    ).rows[0];
    expect(stillWaiting).toEqual({
      status: "pending",
      attempts: 0,
      next_retry_at: null,
    });

    // Runner reconnects -> cleanup runs immediately!
    runnerOnline = true;
    await scheduler.onRunnerReady(runnerId);
    expect(runHook).toHaveBeenCalledOnce();
    expect(finishedCheckouts).toEqual([agent.id]);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM pending_archive_cleanups WHERE agent_id = $1",
          [agent.id]
        )
      ).rowCount
    ).toBe(0);
    scheduler.stop();
  });

  it("marks cleanup failed instead of silently succeeding if worktree was removed before retry", async () => {
    const fakeClock = createFakeClock();
    const agent = makeArchivedAgent("agt_gone");
    await insertArchivedAgentRow(agent.id);

    await recordPendingArchiveCleanup(pool, {
      agentId: agent.id,
      hook: "archive",
      command: ["./bin/dispatch-dev", "down", "--wipe"],
      cwd: agent.worktreePath!,
      runnerId: defaultRunnerId(),
      checkoutPhase: null,
      error: "initial failure",
      now: fakeClock.clock.now,
    });

    const finishedCheckouts: string[] = [];
    // Hook runs 0 commands because resolveArchiveHooks found no checkout.
    const runHook = vi.fn(async () => {});
    const runnerDir = makeRunnerDir({
      ready: true,
      observe: async () => ({
        ownership: "owned",
        owner: agent.id,
        borrowers: [],
        checkout: null,
      }),
    });

    const scheduler = new ArchiveCleanupRunner({
      pool,
      logger: noopLogger,
      runners: () => runnerDir as never,
      getArchivedAgent: async (id) => (id === agent.id ? agent : null),
      finishArchivedCheckout: async (id) => {
        finishedCheckouts.push(id);
      },
      onChanged: vi.fn(),
      clock: fakeClock.clock,
      runHook: runHook as never,
    });

    await scheduler.attemptOne(agent.id);
    const row = (
      await pool.query(
        "SELECT status, attempts, last_error FROM pending_archive_cleanups WHERE agent_id = $1",
        [agent.id]
      )
    ).rows[0];
    expect(row.attempts).toBe(2);
    expect(row.last_error).toContain("Worktree was removed");
    expect(finishedCheckouts).toEqual([]);
    scheduler.stop();
  });

  it("discards a failed cleanup, drops its record, and releases the worktree", async () => {
    const fakeClock = createFakeClock();
    const agent = makeArchivedAgent("agt_discard");
    await insertArchivedAgentRow(agent.id);

    await recordPendingArchiveCleanup(pool, {
      agentId: agent.id,
      hook: "archive",
      command: ["./bin/dispatch-dev", "down", "--wipe"],
      cwd: agent.worktreePath!,
      runnerId: defaultRunnerId(),
      checkoutPhase: null,
      error: "broken script",
      now: fakeClock.clock.now,
    });

    await pool.query(
      "UPDATE pending_archive_cleanups SET status = 'failed', next_retry_at = NULL WHERE agent_id = $1",
      [agent.id]
    );
    const finishedCheckouts: string[] = [];
    const cleared: string[] = [];
    const scheduler = new ArchiveCleanupRunner({
      pool,
      logger: noopLogger,
      runners: () => makeRunnerDir({ ready: true }) as never,
      getArchivedAgent: async (id) => (id === agent.id ? agent : null),
      finishArchivedCheckout: async (id) => {
        finishedCheckouts.push(id);
      },
      onChanged: vi.fn(),
      onCleared: (id) => cleared.push(id),
      clock: fakeClock.clock,
    });

    await scheduler.discard(agent.id);
    expect(finishedCheckouts).toEqual([agent.id]);
    expect(cleared).toEqual([agent.id]);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM pending_archive_cleanups WHERE agent_id = $1",
          [agent.id]
        )
      ).rowCount
    ).toBe(0);
    scheduler.stop();
  });

  it("holds a parent's shared checkout in observedCoOwner while an archived child has pending cleanup", async () => {
    const sharedCheckout = "/tmp/wt-shared";
    await insertArchivedAgentRow("agt_parent", {
      cwd: sharedCheckout,
      worktreePath: sharedCheckout,
    });
    await insertArchivedAgentRow("agt_child", {
      cwd: sharedCheckout,
      worktreePath: null,
      parentAgentId: "agt_parent",
    });

    await recordPendingArchiveCleanup(pool, {
      agentId: "agt_child",
      hook: "archive",
      command: ["./bin/dispatch-dev", "down", "--wipe"],
      cwd: sharedCheckout,
      runnerId: defaultRunnerId(),
      checkoutPhase: null,
      error: "busy",
    });

    const observation = {
      ownership: "owned" as const,
      owner: "agt_parent",
      borrowers: [] as string[],
      checkout: {
        path: sharedCheckout,
        branch: "main",
        stateId: "0".repeat(64),
        unmerged: false,
        changedFiles: [],
        uncommittedFiles: [],
      },
    };
    const parentTarget = {
      id: "agt_parent",
      cwd: sharedCheckout,
      worktreePath: sharedCheckout,
      worktreeBranch: "parent-branch",
      baseBranch: "main",
    };

    expect(await observedCoOwner(pool, parentTarget, observation)).toBe(
      "agt_child"
    );

    await pool.query(
      "DELETE FROM pending_archive_cleanups WHERE agent_id = 'agt_child'"
    );
    expect(await observedCoOwner(pool, parentTarget, observation)).toBeNull();
  });

  it("exposes archiveCleanup on history routes and handles retry-cleanup / discard-cleanup", async () => {
    await insertArchivedAgentRow("agt_hist", { name: "Stuck Mac Agent" });
    await recordPendingArchiveCleanup(pool, {
      agentId: "agt_hist",
      hook: "archive",
      command: ["./bin/dispatch-dev", "down", "--wipe"],
      cwd: "/tmp/wt-agt_hist",
      runnerId: defaultRunnerId(),
      checkoutPhase: null,
      error: "volume in use",
    });

    const retryArchiveCleanup = vi.fn(async () => ({
      status: "pending" as const,
      hook: "archive",
      command: ["./bin/dispatch-dev", "down", "--wipe"],
      cwd: "/tmp/wt-agt_hist",
      attempts: 0,
      maxAttempts: ARCHIVE_CLEANUP_MAX_ATTEMPTS,
      lastError: "volume in use",
      nextRetryAt: null,
      updatedAt: new Date().toISOString(),
    }));
    const discardArchiveCleanup = vi.fn(async () => {});

    const app = Fastify();
    await registerActivityHistoryRoutes(app, {
      pool,
      agentManager: {
        retryArchiveCleanup,
        discardArchiveCleanup,
      } as never,
      parseActivityQuery: () => ({
        start: null,
        end: null,
        tz: "UTC",
        granularity: "day",
      }),
      timeRangeClause: () => ({ clause: "", params: [] }),
      dateTruncTz: () => "",
      escapeLike: (s) => s,
    });

    const listRes = await app.inject("/api/v1/history/agents");
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json();
    expect(listBody.agents).toHaveLength(1);
    expect(listBody.agents[0].archiveCleanup).toMatchObject({
      status: "pending",
      lastError: "volume in use",
      attempts: 1,
      maxAttempts: ARCHIVE_CLEANUP_MAX_ATTEMPTS,
    });

    const detailRes = await app.inject("/api/v1/history/agents/agt_hist");
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().agent.archiveCleanup).toMatchObject({
      status: "pending",
      lastError: "volume in use",
    });

    const retryRes = await app.inject({
      method: "POST",
      url: "/api/v1/history/agents/agt_hist/retry-cleanup",
    });
    expect(retryRes.statusCode).toBe(202);
    expect(retryArchiveCleanup).toHaveBeenCalledWith("agt_hist");

    const discardRes = await app.inject({
      method: "POST",
      url: "/api/v1/history/agents/agt_hist/discard-cleanup",
    });
    expect(discardRes.statusCode).toBe(200);
    expect(discardArchiveCleanup).toHaveBeenCalledWith("agt_hist");

    await app.close();
  });
});
