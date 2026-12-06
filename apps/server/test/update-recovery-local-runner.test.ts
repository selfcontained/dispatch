import { runnerRuntimeDirectory } from "@dispatch/runner-utils/shared/process/runner-runtime";
import "./setup-runner-identity.js";
/*
 * The protected update's fence and probation with the local runner child in
 * them (L3): busy checks read through the child, the fence freezes it after
 * hosts stop, the boundary comes from the frozen child, an abort thaws, and
 * a probation start starts it frozen. The update runtime and maintenance are
 * real; agent-manager and public writer ports are recording stand-ins.
 * Runner-host tests cover the fence over real sessions.
 */
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUpdateRecoveryRuntime } from "../src/server/update-recovery-runtime.js";
import type { RunnerWriterFence as LocalRunnerFence } from "@dispatch/runner-host";

const TX = "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11";
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

async function runtimeWith(
  runnerWriters: LocalRunnerFence | undefined,
  env: NodeJS.ProcessEnv = {},
  order: string[] = []
) {
  const root = await mkdtemp("/tmp/dispatch-l3-fence-");
  roots.push(root);
  vi.stubEnv("DISPATCH_STATE_DIR", root);
  const manager = {
    listAgents: vi.fn(async () => []),
    isPromptHeld: vi.fn(() => false),
    recoveryHostActivity: vi.fn(async () => ({ busy: [], unattached: [] })),
    stopIdleHostsForRecovery: vi.fn(async () => {
      order.push("stop-idle-hosts");
      return { stopped: ["agt_idle"], remaining: [] };
    }),
    updateResumeSnapshot: vi.fn(async () => {
      order.push("resume-receipt");
      return [{ id: "agt_idle", updatedAt: "2026-01-01 00:00:00+00" }];
    }),
    listHostedAgentIds: vi.fn(async () => [] as string[]),
  };
  const stopWriters = vi.fn(async () => {
    order.push("stop-writers");
  });
  const shutdown = vi.fn(async () => {});
  const runtime = createUpdateRecoveryRuntime({
    pool: { query: vi.fn(async () => ({ rows: [{ count: 0 }] })) } as never,
    agentManager: manager as never,
    streamService: { inFlightDeliveryCount: 0 },
    releaseRuntime: { hasActiveCreateJob: () => false },
    config: { port: 12345, filesRoot: root, agentStateRoot: root },
    serverDir: root,
    version: "1.0.1",
    log: log() as never,
    stopWriters,
    shutdown,
    runnerWriters: () => runnerWriters,
    env: {
      DISPATCH_RECOVERY_PROBATION_FILE: path.join(root, "probation.json"),
      ...env,
    },
  });
  return { runtime, manager, stopWriters, shutdown, order };
}

/** A stand-in child that records what the fence asked of it. */
function recordingRunner(order: string[] = []) {
  const runner = {
    activity: vi.fn(async () => "idle" as const),
    freeze: vi.fn(async () => {
      order.push("freeze");
    }),
    thaw: vi.fn(async () => {
      order.push("thaw");
    }),
    frozenSessions: vi.fn(async () => 0),
    frozenProof: vi.fn(async () => ({
      sessions: 0,
      runtimeDirectory: runnerRuntimeDirectory(),
    })),
  } satisfies LocalRunnerFence;
  return runner;
}

describe("update fence with the local runner child", () => {
  it("defers when the child is unavailable: nothing is stopped or frozen and the gate reopens", async () => {
    // The app sees the public writer port's unavailable answer.
    const fence = recordingRunner();
    fence.activity.mockResolvedValueOnce("unavailable" as never);
    const freeze = fence.freeze;
    const { runtime, manager, stopWriters } = await runtimeWith(fence);

    const result = await runtime.maintenance.fence({ transactionId: TX });

    expect(result).toEqual({
      ok: false,
      status: 409,
      code: "BUSY",
      reasons: [{ kind: "local-runner", detail: "unavailable" }],
    });
    expect(stopWriters).not.toHaveBeenCalled();
    expect(manager.stopIdleHostsForRecovery).not.toHaveBeenCalled();
    expect(freeze).not.toHaveBeenCalled();
    expect(runtime.maintenance.mode).toBe("normal");
    expect(
      runtime.maintenance.admit({
        method: "POST",
        url: "/api/v1/x",
        headers: {},
      })
    ).toBeNull();
  });

  it("freezes the child after idle hosts stop and the resume receipt is written, then reads the boundary from it", async () => {
    const order: string[] = [];
    const runner = recordingRunner(order);
    const { runtime } = await runtimeWith(runner, {}, order);

    expect(await runtime.maintenance.fence({ transactionId: TX })).toEqual({
      ok: true,
    });
    expect(order).toEqual([
      "stop-writers",
      "stop-idle-hosts",
      "resume-receipt",
      "freeze",
    ]);
    expect(runtime.maintenance.mode).toBe("fenced");

    expect(await runtime.maintenance.boundary()).toMatchObject({
      hostsStopped: true,
      liveHosts: [],
      localRunner: { sessions: 0, runtimeDirectory: runnerRuntimeDirectory() },
    });
    expect(runner.frozenProof).toHaveBeenCalledTimes(1);

    runner.frozenProof.mockResolvedValueOnce({
      sessions: 2,
      runtimeDirectory: runnerRuntimeDirectory(),
    });
    expect(await runtime.maintenance.boundary()).toMatchObject({
      hostsStopped: false,
      liveHosts: ["local-runner:2"],
    });
    // An unknown answer is never an empty list.
    runner.frozenProof.mockRejectedValueOnce(new Error("no answer"));
    expect(await runtime.maintenance.boundary()).toMatchObject({
      hostsStopped: false,
      liveHosts: ["local-runner"],
    });
  });

  it("fails the fence and restarts when the child does not confirm its freeze, thawing on the way out", async () => {
    const runner = recordingRunner();
    runner.freeze.mockRejectedValueOnce(new Error("no fence answer"));
    const { runtime, shutdown } = await runtimeWith(runner);

    const result = await runtime.maintenance.fence({ transactionId: TX });

    expect(result).toMatchObject({
      ok: false,
      code: "RUNNER_NOT_FROZEN",
    });
    expect(runtime.maintenance.mode).not.toBe("fenced");
    expect(runner.thaw).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalled());
  });

  it("an aborted fence thaws the child", async () => {
    const runner = recordingRunner();
    const { runtime, shutdown } = await runtimeWith(runner);
    await runtime.maintenance.fence({ transactionId: TX });
    expect(runner.thaw).not.toHaveBeenCalled();

    expect(runtime.maintenance.abort(TX)).toEqual({ ok: true });

    expect(runner.thaw).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalled());
  });

  it("a busy child defers like a busy agent", async () => {
    const runner = recordingRunner();
    runner.activity.mockResolvedValueOnce("busy" as never);
    const { runtime, stopWriters } = await runtimeWith(runner);
    expect(
      await runtime.maintenance.fence({ transactionId: TX })
    ).toMatchObject({
      ok: false,
      code: "BUSY",
      reasons: [{ kind: "local-runner", detail: "busy" }],
    });
    expect(stopWriters).not.toHaveBeenCalled();
    expect(runner.freeze).not.toHaveBeenCalled();
  });
});

describe("probation start", () => {
  it("starts the child frozen in probation, and thawed on a normal start", async () => {
    const probation = await runtimeWith(recordingRunner(), {
      DISPATCH_RECOVERY_PROBATION: "1",
      DISPATCH_RECOVERY_TRANSACTION_ID: TX,
      DISPATCH_RECOVERY_NONCE: "a".repeat(64),
      DISPATCH_RECOVERY_INSTANCE_ID: "instance-a",
      DISPATCH_RECOVERY_EXPECTED_VERSION: "1.0.1",
    });
    await probation.runtime.loadProbation();
    expect(probation.runtime.maintenance.mode).toBe("probation");
    expect(probation.runtime.writersStartFrozen()).toBe(true);

    const normal = await runtimeWith(recordingRunner());
    await normal.runtime.loadProbation();
    expect(normal.runtime.writersStartFrozen()).toBe(false);
  });
});
