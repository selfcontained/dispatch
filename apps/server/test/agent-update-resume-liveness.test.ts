import "./setup-runner-identity.js";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agents/manager.js";
import { createReconciler } from "../src/agents/reconciler.js";
import { createUpdateResumeRecovery } from "../src/update-recovery/resume-runtime.js";
import {
  readResumeReceipt,
  writeResumeReceipt,
} from "../src/update-recovery/resume-receipt.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

function fixture() {
  const entries = ["agt_a", "agt_b", "agt_c", "agt_z_first_created"].map(
    (id) => ({ id, updatedAt: "2026-01-01 00:00:00.123456+00" })
  );
  const rows = new Map(
    entries.map((e) => [
      e.id,
      {
        ...e,
        status: "running",
        stamp: e.updatedAt,
        cliSessionId: `original-${e.id}`,
        lastError: null as string | null,
      },
    ])
  );
  const claims = new Map<string, string>();
  const alive = new Set<string>();
  const starts: string[] = [];
  const writes = vi.fn();
  let rejectCas = false;
  const pool = {
    query: vi.fn(async (sql: string, args: unknown[] = []) => {
      const row = rows.get(args[0] as string);
      if (sql.includes("UPDATE agents SET status = 'creating'")) {
        if (
          rejectCas ||
          !row ||
          row.status !== args[2] ||
          row.updatedAt !== args[1]
        )
          return { rows: [] };
        row.status = "creating";
        row.updatedAt = row.stamp = "2026-01-01 00:00:01.123456+00";
        return { rows: [{ id: row.id }] };
      }
      if (sql.includes("AS unchanged"))
        return { rows: row ? [{ unchanged: row.updatedAt === args[1] }] : [] };
      if (sql.includes("AS stamp"))
        return { rows: row ? [{ stamp: row.stamp }] : [] };
      return {
        rows: [...rows.values()].map((row) => ({
          ...row,
          updateStamp: row.stamp,
        })),
      };
    }),
  };
  const runtime = {
    tracksProcesses: () => true,
    listHosted: vi.fn(async () => ["agt_a"]),
    stop: vi.fn(async () => {}),
    isAlive: vi.fn(async (id: string) => alive.has(id)),
    attach: vi.fn(async () => false),
    readLogTail: vi.fn(async () => ""),
  };
  const manager: AgentManager = Object.assign(
    Object.create(AgentManager.prototype),
    {
      hasRunnerDrainReceipt: () => false,
      pool,
      runtime,
      updateRecoveryClaims: claims,
      lifecycleOperations: new Map(),
      deferredLegacyMcp: new Set(),
      stoppingOrArchiving: new Set(),
      recyclingHosts: new Set(),
      logger: { warn: vi.fn(), info: vi.fn() },
      getAgent: async (id: string) => ({ ...rows.get(id)! }),
      setAgentStatus: async (id: string, status: string, error: string) => {
        writes(id, status);
        Object.assign(rows.get(id)!, {
          status,
          lastError: error,
          updatedAt: "changed",
          stamp: "changed",
        });
      },
      startAgentClaimed: async (id: string) => {
        starts.push(rows.get(id)!.cliSessionId);
        alive.add(id);
        rows.get(id)!.status = "running";
      },
      streamRecorder: { setCwd: vi.fn() },
      streamStore: { settleInterrupted: vi.fn() },
    }
  );
  const guard = (id: string, stamp: string, action: () => Promise<void>) =>
    (
      manager as unknown as {
        withCurrentHostObservation(
          id: string,
          stamp: string,
          action: () => Promise<void>
        ): Promise<void>;
      }
    ).withCurrentHostObservation(id, stamp, action);
  const reconciler = createReconciler({
    pool,
    runtime,
    logger: {},
    diagnostics: { maybeMaintenanceLogs: async () => {} },
    getAgent: manager.getAgent.bind(manager),
    setAgentStatus: writes,
    setReconnectProgress: vi.fn(),
    settleStream: vi.fn(),
    notifyBlocked: vi.fn(),
    withCurrentHostObservation: guard,
    updateResumePending: (id, stamp) => claims.get(id) === stamp,
  } as unknown as Parameters<typeof createReconciler>[0]);
  return {
    entries,
    rows,
    claims,
    alive,
    starts,
    writes,
    pool,
    runtime,
    manager,
    reconciler,
    rejectCas: () => {
      rejectCas = true;
    },
  };
}

it("keeps all four legacy receipt claims when a send probes the first-created agent before its resume", async () => {
  const f = fixture();
  const root = await mkdtemp("/tmp/dispatch-resume-liveness-");
  roots.push(root);
  const file = path.join(root, "resume.json");
  const receipt = {
    formatVersion: 1 as const,
    transactionId: "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
    createdAt: new Date().toISOString(),
    agents: f.entries,
  };
  await writeResumeReceipt(file, receipt);
  const entered = deferred();
  const release = deferred();
  const recovery = createUpdateResumeRecovery({
    file,
    localReady: () => true,
    hold: async (entries) => {
      f.claims.clear();
      for (const e of entries) {
        const row = f.rows.get(e.id)!;
        if (row.status === "running" && row.updatedAt === e.updatedAt)
          f.claims.set(e.id, row.stamp);
      }
    },
    resume: async (entry) => {
      if (entry.id === "agt_a") {
        entered.resolve();
        await release.promise;
      }
      await f.manager.resumeAgentsAfterUpdate([entry], "running");
    },
    log: { warn: vi.fn(), error: vi.fn() },
  });
  await recovery.load();
  await f.manager.restoreRunningAgents();
  await f.reconciler.reconcileAgentStatuses();
  const draining = recovery.start();
  await entered.promise;
  await expect(
    f.manager.getTerminalAccess("agt_z_first_created")
  ).rejects.toMatchObject({
    message: "Agent is still starting.",
    statusCode: 409,
  });
  expect(f.writes).not.toHaveBeenCalled();
  release.resolve();
  await draining;
  recovery.close();
  expect(f.starts).toEqual(f.entries.map((e) => `original-${e.id}`));
  expect(await readResumeReceipt(file)).toEqual({ status: "none" });
});

it("discards a stale reconcile probe after a lifecycle resume changes the row", async () => {
  const f = fixture();
  const entered = deferred();
  const release = deferred();
  f.runtime.attach.mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return false;
  });
  // Capture dead results before the claim starts, then finish probes afterward.
  f.runtime.isAlive.mockResolvedValue(false);
  const pass = f.reconciler.reconcileAgentStatuses();
  await entered.promise;
  await f.manager.resumeAgentsAfterUpdate(f.entries, "running");
  release.resolve();
  await pass;
  expect(f.writes).not.toHaveBeenCalled();
});

it("serializes terminal liveness with a queued lifecycle resume", async () => {
  const f = fixture();
  const entered = deferred();
  const release = deferred<boolean>();
  f.runtime.isAlive.mockImplementationOnce(async () => {
    entered.resolve();
    return release.promise;
  });
  const access = f.manager.getTerminalAccess("agt_a");
  await entered.promise;
  const resume = f.manager.resumeAgentsAfterUpdate([f.entries[0]], "running");
  expect(f.starts).toEqual([]);
  release.resolve(true);
  await access;
  await resume;
  expect(f.starts).toEqual(["original-agt_a"]);
  expect(f.writes).not.toHaveBeenCalled();
});

it("retains durable intent and reports an unexplained CAS miss for retry", async () => {
  const f = fixture();
  f.rejectCas();
  const root = await mkdtemp("/tmp/dispatch-resume-cas-");
  roots.push(root);
  const file = path.join(root, "resume.json");
  await writeResumeReceipt(file, {
    formatVersion: 1,
    transactionId: "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
    createdAt: new Date().toISOString(),
    agents: f.entries,
  });
  const error = vi.fn();
  const recovery = createUpdateResumeRecovery({
    file,
    localReady: () => true,
    hold: async () => {},
    resume: async (entry) => {
      await f.manager.resumeAgentsAfterUpdate([entry], "running");
    },
    log: { error, warn: vi.fn() },
  });
  await recovery.load();
  await recovery.start();
  recovery.close();
  expect(error).toHaveBeenCalledWith(
    {
      err: expect.objectContaining({
        message: "Update resume claim was not acquired for agt_a",
      }),
    },
    "Update resume intent retained; retrying when Local is ready"
  );
  expect(await readResumeReceipt(file)).toMatchObject({
    status: "ok",
    receipt: { agents: f.entries },
  });
  expect(f.starts).toEqual([]);
});

it("lets an explicit Stop or microsecond-new work supersede resume", async () => {
  const f = fixture();
  Object.assign(f.rows.get("agt_a")!, {
    status: "stopped",
    updatedAt: "2026-01-01 00:00:00.123457+00",
  });
  f.rows.get("agt_b")!.updatedAt = "2026-01-01 00:00:00.123457+00";
  await f.manager.resumeAgentsAfterUpdate(f.entries, "running");
  expect(f.starts).toEqual(["original-agt_c", "original-agt_z_first_created"]);
});

it("admits read-only live access to a recycle queue while replacement owns the lock", async () => {
  const f = fixture();
  const entered = deferred();
  const release = deferred();
  const internal = f.manager as unknown as {
    recyclingHosts: Set<string>;
    serializeLifecycle(id: string, action: () => Promise<void>): Promise<void>;
  };
  internal.recyclingHosts.add("agt_a");
  f.alive.add("agt_a");
  const replacement = internal.serializeLifecycle("agt_a", async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    expect(await f.manager.getTerminalAccess("agt_a")).toEqual({
      mode: "live",
    });
    expect(f.writes).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await replacement;
  }
});

it("queues durable stop replay behind a transient reconcile observation guard", async () => {
  const id = "agt_pending_stop";
  let pending = true;
  const intent = {
    agent_id: id,
    runner_id: "r1",
    launch_id: "old-launch",
    force: true,
  };
  const retryStop = vi.fn(async () => {});
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("AS stamp")) return { rows: [{ stamp: "100" }] };
      if (sql.includes("DELETE FROM pending_agent_stops")) {
        pending = false;
        return { rows: [] };
      }
      if (sql.includes("FROM pending_agent_stops"))
        return { rows: pending ? [intent] : [] };
      throw new Error(`Unexpected query: ${sql}`);
    }),
  };
  const manager = Object.assign(Object.create(AgentManager.prototype), {
    pool,
    runtime: { retryStop },
    logger: { warn: vi.fn() },
    lifecycleOperations: new Map(),
    deferredLegacyMcp: new Set(),
    updateRecoveryClaims: new Map(),
    hasRunnerDrainReceipt: () => false,
    retryingStops: false,
    getAgent: async () => ({
      id,
      status: "running",
      hostLaunchId: "newer-launch",
    }),
  }) as AgentManager;
  const internal = manager as unknown as {
    withCurrentHostObservation(
      id: string,
      stamp: string,
      action: () => Promise<void>
    ): Promise<void>;
    serializeLifecycle<T>(id: string, action: () => Promise<T>): Promise<T>;
    retryPendingStops(): Promise<void>;
  };
  const entered = deferred();
  const release = deferred();
  const queued = deferred();
  const guard = internal.withCurrentHostObservation(id, "100", async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const serialize = internal.serializeLifecycle.bind(internal);
  const spy = vi
    .spyOn(internal, "serializeLifecycle")
    .mockImplementation((agentId, action) => {
      const work = serialize(agentId, action);
      queued.resolve();
      return work;
    });
  const replay = internal.retryPendingStops();
  try {
    // A skipped stop completes immediately. A correctly queued stop signals
    // admission but cannot finish until this test releases the observation.
    const outcome = await Promise.race([
      replay.then(() => "finished"),
      queued.promise.then(() => "queued"),
    ]);
    expect(outcome).toBe("queued");
    expect(retryStop).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await Promise.all([guard, replay]);
    spy.mockRestore();
  }
  expect(retryStop).toHaveBeenCalledExactlyOnceWith(
    id,
    true,
    "r1",
    "old-launch"
  );
  expect(pending).toBe(false);
});
