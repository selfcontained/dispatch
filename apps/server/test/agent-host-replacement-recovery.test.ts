import "./setup-runner-identity.js";
import { expect, it, vi } from "vitest";
import { AgentManager, UPDATE_RESUME_MESSAGE } from "../src/agents/manager.js";
import { createReconciler } from "../src/agents/reconciler.js";

// Exercise the actual manager lifecycle/CAS code with a single in-memory row.
// No manager constructor, database, runner, host, or engine is started.
function fixture(type: "claude" | "codex") {
  const row = {
    id: "agt_replaced",
    type,
    status: "running",
    updateStamp: "100",
    updatedAt: "2026-01-01T00:00:00Z",
    cliSessionId: "same-session",
    lastError: null as string | null,
  };
  let replacement = false;
  let alive = true;
  const consume = vi.fn(() => {
    const result = replacement;
    replacement = false;
    return result;
  });
  const claims = new Map<string, string>();
  const stopping = new Set<string>();
  const starts: string[] = [];
  const pool = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes("UPDATE agents SET status = 'creating'")) {
        if (row.status !== values[2] || row.updatedAt !== values[1])
          return { rows: [] };
        row.status = "creating";
        row.updatedAt = "2026-01-01T00:00:02Z";
        return { rows: [{ id: row.id }] };
      }
      if (sql.includes("AS stamp"))
        return { rows: [{ stamp: row.updateStamp }] };
      return { rows: row.status === "running" ? [{ ...row }] : [] };
    }),
  };
  const runtime = {
    tracksProcesses: () => true,
    attach: vi.fn(async () => false),
    isAlive: vi.fn(async () => alive),
    takeHostReplacement: consume,
  };
  const logger = { warn: vi.fn(), info: vi.fn() };
  const manager: AgentManager = Object.assign(
    Object.create(AgentManager.prototype),
    {
      pool,
      runtime,
      logger,
      updateRecoveryClaims: claims,
      lifecycleOperations: new Map(),
      deferredLegacyMcp: new Set(),
      stoppingOrArchiving: stopping,
      hasRunnerDrainReceipt: () => false,
      getAgent: async () => ({ ...row }),
      streamRecorder: { setCwd: vi.fn(), reconcile: vi.fn(async () => {}) },
      streamStore: { settleInterrupted: vi.fn() },
      setAgentStatus: async (
        _id: string,
        status: string,
        error: string | null,
        updated?: (stamp: string) => void
      ) => {
        row.status = status;
        row.lastError = error;
        row.updatedAt = "2026-01-01T00:00:01Z";
        updated?.(row.updatedAt);
        return true;
      },
      startAgentClaimed: async () => {
        starts.push(row.cliSessionId);
        alive = true;
        row.status = "running";
      },
    }
  );
  const recover = (id: string, stamp: string) =>
    (
      manager as unknown as {
        recoverReplacedHost(id: string, stamp: string): Promise<boolean>;
      }
    ).recoverReplacedHost(id, stamp);
  const reconciler = createReconciler({
    pool,
    runtime,
    logger,
    diagnostics: { maybeMaintenanceLogs: async () => {} },
    getAgent: async () => ({ ...row }),
    setAgentStatus: vi.fn(),
    notifyBlocked: vi.fn(),
    setReconnectProgress: vi.fn(),
    settleStream: vi.fn(),
    recoverReplacedHost: recover,
    updateResumePending: (id: string, stamp: string) =>
      claims.get(id) === stamp,
  } as unknown as Parameters<typeof createReconciler>[0]);
  return {
    row,
    manager,
    reconciler,
    consume,
    claims,
    stopping,
    starts,
    replaced: () => {
      alive = false;
      replacement = true;
    },
  };
}

it.each(["claude", "codex"] as const)(
  "resumes a %s replacement completed after startup classified it pending",
  async (type) => {
    const f = fixture(type);
    expect(await f.manager.restoreRunningAgents()).toEqual({
      attached: [],
      lost: [],
      resumes: [],
    });
    expect(f.consume).not.toHaveBeenCalled();
    f.replaced();
    await f.reconciler.reconcileAgentStatuses();
    // Drain the queued lifecycle resume without a time-based race.
    await f.manager.resumeAgentsAfterUpdate([]);
    await vi.waitFor(() => expect(f.starts).toEqual(["same-session"]));
    await f.reconciler.reconcileAgentStatuses();
    expect(f.starts).toHaveLength(1);
  }
);

it("leaves a durable update claim in charge without consuming the replacement", async () => {
  const f = fixture("claude");
  f.replaced();
  f.claims.set(f.row.id, f.row.updateStamp);
  expect((await f.manager.restoreRunningAgents()).resumes).toEqual([]);
  await f.reconciler.reconcileAgentStatuses();
  expect(f.consume).not.toHaveBeenCalled();
  await Promise.all([
    f.manager.resumeAgentsAfterUpdate(
      [{ id: f.row.id, updatedAt: f.row.updatedAt }],
      "running"
    ),
    f.manager.resumeAgentsAfterUpdate(
      [{ id: f.row.id, updatedAt: f.row.updatedAt }],
      "running"
    ),
  ]);
  expect(f.starts).toEqual(["same-session"]);
});

it("a user Stop supersedes the startup replacement resume receipt", async () => {
  const f = fixture("claude");
  f.replaced();
  const { resumes } = await f.manager.restoreRunningAgents();
  expect(f.row.lastError).toBe(UPDATE_RESUME_MESSAGE);
  f.row.updatedAt = "2026-01-01T00:00:03Z"; // explicit Stop refreshes the row, even when already stopped
  expect(await f.manager.resumeAgentsAfterUpdate(resumes)).toEqual([]);
  expect(f.starts).toEqual([]);
});

it("keeps interrupted creates on the ordinary startup cleanup path", async () => {
  const f = fixture("claude");
  f.row.status = "creating";
  f.replaced();
  // This is a legacy/unattempted create, not an established running session.
  const recover = (
    f.manager as unknown as {
      recoverReplacedHost(id: string, stamp: string): Promise<boolean>;
    }
  ).recoverReplacedHost.bind(f.manager);
  expect(await recover(f.row.id, f.row.updateStamp)).toBe(false);
  expect(f.consume).not.toHaveBeenCalled();
  expect(f.starts).toEqual([]);
});
