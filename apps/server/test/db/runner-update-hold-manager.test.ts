import { StreamService } from "../../src/chat/service.js";
import {
  launchOutcomeUncertain,
  launchHostStarted,
} from "../../src/agents/launch-failure.js";
import { RunnerAcknowledgementLost } from "@dispatch/runner-host";
import { hostPrivateState } from "../helpers/runner-host-ports.js";
import { defaultRunnerId } from "../helpers/runner-host-public.js";
import {
  enrolledTarget,
  seedEnrolledProject,
  managerEnrolledRunner,
} from "../helpers/manager-enrolled-runner.js";
import { withTestWorkspaceRunner } from "../helpers/test-workspace-runner.js";
/**
 * Launches, starts and stops for agents on a runner held for an update:
 * held before anything is attempted, persisted across a controller restart,
 * cancelled by a stop, re-held after a fence refusal, run once on release.
 * Agents on other runners and local agents are untouched.
 */
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { type EnrolledFixture as RemoteRunnerService } from "../helpers/runner-host-public.js";
import type { AgentRuntime, RuntimeLaunch } from "../../src/agents/runtime.js";
import { trackHoldWork } from "../helpers/hold-work.js";
import { setupTestDb, teardownTestDb, runTestMigrations } from "./setup.js";

vi.mock("../../src/shared/lib/run-command.js", () => ({
  runCommand: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
}));
const { AgentManager: HostAgentManager } =
  await import("../helpers/agent-manager.js");
const AgentManager = withTestWorkspaceRunner(HostAgentManager);
type Manager = InstanceType<typeof AgentManager>;
const { deleteAgentDirect } = await import("../helpers/archive.js");
const { createInertRuntime } = await import("../../src/agents/runtime.js");
const { RunnerUpdateFenced } = await import("@dispatch/runner-host");
const { createTestRunnerHolds, fileRunnerHoldStore } =
  await import("../helpers/runner-host-public.js");
import type { RunnerUpdateHoldsService } from "@dispatch/runner-host";

const noopLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  trace: () => {},
  child: () => noopLogger,
  silent: () => {},
  level: "silent",
} as unknown as import("fastify").FastifyBaseLogger;

const testConfig = (root: string) =>
  ({
    host: "127.0.0.1",
    port: 6767,
    databaseUrl: "",
    authToken: "test-token",
    filesRoot: path.join(root, "files"),
    dispatchBinDir: path.join(root, "bin"),
    codexBin: "/bin/echo",
    claudeBin: "/bin/echo",
    opencodeBin: "/bin/opencode",
    agentStateRoot: path.join(root, "agents"),
    agentRuntime: "acp",
    tls: null,
  }) satisfies import("../../src/config.js").AppConfig;

const ATTEMPT = "11111111-1111-4111-8111-111111111111";
const HELD = enrolledTarget("r1");
const OTHER = enrolledTarget("r2");
const OWNER_REVIEW = {
  launcherId: "agt_launcher",
  persona: "runtime-owner",
  expectedWorkspace: "/workspace",
  attempt: 0 as const,
};

let pool: Pool;
let dir: string;
let holdsFile: string;
let opened: RunnerUpdateHoldsService[] = [];
let work = new Map<
  RunnerUpdateHoldsService,
  ReturnType<typeof trackHoldWork>
>();

function spyRuntime() {
  let sessions = 0;
  return {
    ...createInertRuntime(),
    tracksProcesses: () => true,
    launch: vi.fn(async (input: RuntimeLaunch) => ({
      sessionId: input.resumeSessionId ?? `sess_${++sessions}`,
      resumed: input.resumeSessionId !== null,
    })),
    attach: vi.fn(async () => false),
    isAlive: vi.fn(async () => false),
    prompt: vi.fn(() => ({
      accepted: Promise.resolve(),
      settled: Promise.resolve(),
    })),
    stop: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    readLogTail: vi.fn(async () => ""),
    listHosted: vi.fn(async () => []),
    onEvent: () => () => {},
  } satisfies AgentRuntime;
}
type Spy = ReturnType<typeof spyRuntime>;

const { remote, call, refuseNext } = managerEnrolledRunner();

async function openHolds(boundMs?: number) {
  const holds = createTestRunnerHolds({
    store: fileRunnerHoldStore(holdsFile, undefined, hostPrivateState),
    logger: noopLogger,
    ...(boundMs ? { boundMs } : {}),
  });
  opened.push(holds);
  work.set(holds, trackHoldWork(holds));
  await holds.load();
  holds.start();
  return holds;
}

function managerOn(holds: RunnerUpdateHoldsService, runtime: Spy) {
  return new AgentManager(pool, noopLogger, testConfig(dir), {
    runtime,
    remote,
    holds,
  });
}

const launchesFor = (runtime: Spy, id: string) =>
  runtime.launch.mock.calls.filter(([input]) => input.agentId === id);
const promptsFor = (runtime: Spy, id: string) =>
  runtime.prompt.mock.calls
    .filter(([agentId]) => agentId === id)
    .map(([, text]) => text);
const statusOf = async (id: string) =>
  (await pool.query("SELECT status FROM agents WHERE id = $1", [id])).rows[0]
    ?.status;

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  await seedEnrolledProject(pool);
});
afterAll(async () => {
  await teardownTestDb();
});
beforeEach(async () => {
  refuseNext.clear();
  call.mockClear();
  await pool.query("DELETE FROM blocks");
  await pool.query("DELETE FROM files");
  await pool.query("DELETE FROM agents");
  dir = await mkdtemp(path.join(os.tmpdir(), "dispatch-hold-manager-"));
  holdsFile = path.join(dir, "holds.json");
});
afterEach(async () => {
  vi.useRealTimers();
  for (const holds of opened.splice(0)) holds.close();
  // A released launch saves its outcome after the agent already reads running.
  for (const tracked of work.values()) await tracked.settled();
  work.clear();
  await rm(dir, { recursive: true, force: true });
});

describe("launches on a runner held for an update", () => {
  it("holds only the held runner's launch and runs it once on release", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    await holds.begin("r1", ATTEMPT);

    const held = await manager.createAgent({
      ...HELD,
      initialPrompt: "held work",
    });
    const other = await manager.createAgent({
      ...OTHER,
      initialPrompt: "other work",
    });
    const local = await manager.createAgent({
      cwd: "/tmp",
      useWorktree: false,
      initialPrompt: "local work",
    });

    expect(launchesFor(runtime, held.id)).toHaveLength(0);
    expect(await statusOf(held.id)).toBe("creating");
    expect(holds.counts("r1").launches).toBe(1);
    expect(launchesFor(runtime, other.id)).toHaveLength(1);
    expect(launchesFor(runtime, local.id)).toHaveLength(1);
    expect(await statusOf(other.id)).toBe("running");
    expect(await statusOf(local.id)).toBe("running");

    await holds.release("r1", ATTEMPT, "committed");
    await work.get(holds)!.settled();
    expect(await statusOf(held.id)).toBe("running");
    expect(launchesFor(runtime, held.id)).toEqual([
      [
        expect.objectContaining({
          placement: "r1",
          resumeSessionId: null,
        }),
      ],
    ]);
    expect(
      promptsFor(runtime, held.id).filter((p) => p.includes("held work"))
    ).toHaveLength(1);
    expect(holds.counts("r1").launches).toBe(0);
  });

  it.each([false, true])(
    "settles a failed held create once after release (fence race: %s)",
    async (fenceRace) => {
      const holds = await openHolds();
      const runtime = spyRuntime();
      if (fenceRace)
        runtime.launch.mockImplementationOnce(async () => {
          await holds.begin("r1", ATTEMPT);
          throw new RunnerUpdateFenced("updating");
        });
      else await holds.begin("r1", ATTEMPT);
      runtime.launch.mockRejectedValueOnce(new Error("handshake failed"));
      const manager = managerOn(holds, runtime);
      const launch = vi.spyOn(manager as any, "launchAgent");
      const onLaunchFailure = vi.fn(async (_id: string, _error: unknown) => {});
      manager.setOwnerReviewFailureHandler((id, error) =>
        onLaunchFailure(id, error)
      );
      const agent = await manager.createAgent(
        { ...HELD },
        { detachLaunch: true, ownerReview: OWNER_REVIEW }
      );
      await launch.mock.results[0].value;
      expect(holds.counts("r1").launches).toBe(1);
      expect(onLaunchFailure).not.toHaveBeenCalled();
      await holds.release("r1", ATTEMPT, "committed");
      await work.get(holds)!.settled();
      expect(await statusOf(agent.id)).toBe("error");
      expect(onLaunchFailure).toHaveBeenCalledExactlyOnceWith(
        agent.id,
        expect.any(Error)
      );
    }
  );

  it("does not retry a create explicitly stopped during startup", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<{
      sessionId: string;
      resumed: boolean;
    }>();
    runtime.launch.mockImplementationOnce(async () => {
      entered.resolve();
      return pending.promise;
    });
    const manager = managerOn(holds, runtime);
    const launch = vi.spyOn(manager as any, "launchAgent");
    const onLaunchFailure = vi.fn(async (_id: string, _error: unknown) => {});
    manager.setOwnerReviewFailureHandler((id, error) =>
      onLaunchFailure(id, error)
    );
    const agent = await manager.createAgent(
      { ...HELD },
      { detachLaunch: true, ownerReview: OWNER_REVIEW }
    );
    await entered.promise;
    await manager.stopAgent(agent.id);
    pending.reject(new Error("engine terminated during handshake"));
    await expect(launch.mock.results[0].value).rejects.toThrow();
    expect(await statusOf(agent.id)).toBe("stopped");
    expect(onLaunchFailure).not.toHaveBeenCalled();
  });

  it("keeps the replacement failure handler when the replacement is held", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const secondAttempt = "22222222-2222-4222-8222-222222222222";
    await holds.begin("r1", ATTEMPT);
    runtime.launch
      .mockImplementationOnce(async () => {
        await holds.begin("r1", secondAttempt);
        throw new Error("original handshake failed");
      })
      .mockRejectedValueOnce(new Error("replacement handshake failed"));
    const replacementQueued = Promise.withResolvers<string>();
    const terminal = vi.fn(async (_id: string, _error: unknown) => {});
    const firstFailure = vi.fn(async (_id: string, _error: unknown) => {
      const replacement = await manager.createAgent(
        { ...HELD },
        { detachLaunch: true, ownerReview: { ...OWNER_REVIEW, attempt: 1 } }
      );
      replacementQueued.resolve(replacement.id);
    });
    manager.setOwnerReviewFailureHandler((id, error, attempt) =>
      attempt.attempt === 0 ? firstFailure(id, error) : terminal(id, error)
    );
    const launch = vi.spyOn(manager as any, "launchAgent");
    await manager.createAgent(
      { ...HELD },
      { detachLaunch: true, ownerReview: OWNER_REVIEW }
    );
    await launch.mock.results[0].value;
    await holds.release("r1", ATTEMPT, "committed");
    const replacementId = await replacementQueued.promise;
    await launch.mock.results[1].value;
    expect(await statusOf(replacementId)).toBe("creating");
    expect(terminal).not.toHaveBeenCalled();
    await holds.release("r1", secondAttempt, "committed");
    await work.get(holds)!.settled();
    expect(firstFailure).toHaveBeenCalledTimes(1);
    expect(terminal).toHaveBeenCalledExactlyOnceWith(
      replacementId,
      expect.any(Error)
    );
    expect(runtime.launch).toHaveBeenCalledTimes(2);
  });

  it("preserves an uncertain launch outcome with the original host still alive", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    runtime.isAlive.mockResolvedValue(true);
    runtime.launch.mockRejectedValueOnce(
      new RunnerAcknowledgementLost("ack lost")
    );
    const manager = managerOn(holds, runtime);
    const failure = Promise.withResolvers<unknown>();
    manager.setOwnerReviewFailureHandler(async (_id, error) => {
      failure.resolve(error);
    });
    await manager.createAgent(
      { ...HELD },
      { detachLaunch: true, ownerReview: OWNER_REVIEW }
    );
    expect(launchOutcomeUncertain(await failure.promise)).toBe(true);
    expect(runtime.launch).toHaveBeenCalledTimes(1);
    expect(runtime.stop).not.toHaveBeenCalled();
  });

  it("rejects a delayed local replacement after the owner changes workspace", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const owner = await manager.createAgent({ cwd: dir, useWorktree: false });
    const other = path.join(dir, "other-checkout");
    await mkdir(other);
    await pool.query("UPDATE agents SET workspace_path = $2 WHERE id = $1", [
      owner.id,
      other,
    ]);
    const launched = runtime.launch.mock.calls.length;
    await expect(
      manager.createAgent(
        {
          cwd: owner.cwd,
          parentAgentId: owner.id,
          role: "review",
          useWorktree: false,
        },
        { useWorktreeOf: owner.id, expectedWorkspace: dir }
      )
    ).rejects.toThrow("workspace changed");
    expect(runtime.launch).toHaveBeenCalledTimes(launched);
  });

  it("keeps format-1 mixed holds readable by the previous strict store", async () => {
    const holds = await openHolds();
    const manager = managerOn(holds, spyRuntime());
    await holds.begin("r1", ATTEMPT);
    const owner = await manager.createAgent(
      { ...HELD, initialPrompt: "owner assignment" },
      { ownerReview: OWNER_REVIEW }
    );
    const ordinary = await manager.createAgent({
      ...HELD,
      initialPrompt: "ordinary assignment",
    });
    // update-hold.ts is unchanged from origin/main; this is the previous strict format-1 reader.
    const previous = await fileRunnerHoldStore(
      holdsFile,
      undefined,
      hostPrivateState
    ).read();
    expect(previous?.holds[0].launches.map((entry) => entry.agentId)).toEqual([
      owner.id,
      ordinary.id,
    ]);
    expect(
      previous?.holds[0].launches.map((entry) => entry.create?.initialPrompt)
    ).toEqual(["owner assignment", "ordinary assignment"]);
    expect(await readFile(holdsFile, "utf8")).not.toContain("ownerReview");
  });

  it("retains a held reviewer failure for a stopped launcher in the real stream service", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const launcher = await manager.createAgent({ ...HELD });
    await manager.stopAgent(launcher.id);
    const inject = vi.fn(async () => {});
    const stream = new StreamService({
      pool,
      filesRoot: testConfig(dir).filesRoot,
      getAgent: (id) => manager.getAgent(id),
      publishUiEvent() {},
      delivery: {
        access: (id) => manager.getTerminalAccess(id),
        inject,
        held: () => false,
        activeTurn: () => false,
        cancel: async () => {},
      },
    });
    const report = Promise.withResolvers<string>();
    manager.setOwnerReviewFailureHandler(
      async (reviewerId, _error, attempt) => {
        const block = await stream.post(
          reviewerId,
          {
            to: attempt.launcherId,
            text: "Reviewer failed after one retry.",
            placement: "home",
          },
          { retainUnavailableRecipient: true }
        );
        report.resolve(block.id);
      }
    );
    await holds.begin("r1", ATTEMPT);
    const review = await manager.createAgent(
      { ...HELD },
      { ownerReview: { ...OWNER_REVIEW, launcherId: launcher.id, attempt: 1 } }
    );
    await expect(
      stream.post(review.id, { to: launcher.id, text: "ordinary message" })
    ).rejects.toThrow("not running");
    runtime.launch.mockRejectedValueOnce(new Error("handshake failed"));
    await holds.release("r1", ATTEMPT, "committed");
    await work.get(holds)!.settled();
    const block = await stream.store.getById(await report.promise);
    expect(block).toMatchObject({
      toAgentId: launcher.id,
      text: "Reviewer failed after one retry.",
      delivered: false,
    });
    expect(inject).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "reports post-host setup failure without replacing the live host (owner: %s)",
    async (owner) => {
      const holds = await openHolds();
      const runtime = spyRuntime();
      const manager = managerOn(holds, runtime);
      const attention = vi.fn();
      manager.onAttention(attention);
      const failure = Promise.withResolvers<unknown>();
      manager.setOwnerReviewFailureHandler(async (_id, error) => {
        failure.resolve(error);
      });
      runtime.launch.mockImplementationOnce(async () => {
        (manager as any).launchContextRecorder = {
          resolvePromptSource: async () => {
            throw new Error("assignment setup failed");
          },
        };
        return { sessionId: "live-host", resumed: false };
      });
      await expect(
        manager.createAgent(
          { cwd: dir, useWorktree: false, initialPrompt: "Do the assignment" },
          owner ? { ownerReview: OWNER_REVIEW } : {}
        )
      ).rejects.toThrow("assignment setup failed");
      const [agent] = await manager.listAgents();
      expect(agent).toMatchObject({
        status: "error",
        setupPhase: null,
        lastError: "assignment setup failed",
      });
      expect(attention).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "blocked",
          message: expect.stringContaining("assignment setup failed"),
        })
      );
      expect(runtime.launch).toHaveBeenCalledTimes(1);
      expect(runtime.prompt).not.toHaveBeenCalled();
      if (owner) expect(launchHostStarted(await failure.promise)).toBe(true);
    }
  );

  it("keeps a held launch across a controller restart and runs it once", async () => {
    const first = await openHolds();
    const before = spyRuntime();
    const manager = managerOn(first, before);
    await first.begin("r1", ATTEMPT);
    const held = await manager.createAgent({
      ...HELD,
      initialPrompt: "survives restart",
    });
    expect(launchesFor(before, held.id)).toHaveLength(0);
    first.close();

    // A new process: no host anywhere, and a launch older than the grace.
    const holds = await openHolds();
    const runtime = spyRuntime();
    const restarted = managerOn(holds, runtime);
    await pool.query(
      "UPDATE agents SET updated_at = NOW() - interval '1 hour' WHERE id = $1",
      [held.id]
    );
    const { lost } = await restarted.restoreRunningAgents();
    expect(lost).not.toContain(held.id);
    await restarted.reconcileAgentStatuses();
    expect(await statusOf(held.id)).toBe("creating");
    expect(runtime.attach).not.toHaveBeenCalledWith(held.id);

    await holds.release("r1", ATTEMPT, "rolled_back");
    await work.get(holds)!.settled();
    expect(await statusOf(held.id)).toBe("running");
    expect(launchesFor(runtime, held.id)).toHaveLength(1);
    expect(launchesFor(before, held.id)).toHaveLength(0);
    expect(
      promptsFor(runtime, held.id).filter((p) => p.includes("survives restart"))
    ).toHaveLength(1);
  });

  it("restores owner attempts across restarts without a third create", async () => {
    const first = await openHolds();
    const firstManager = managerOn(first, spyRuntime());
    await first.begin("r1", ATTEMPT);
    const launcherId = "agt_owner_launcher";
    const original = await firstManager.createAgent(
      { ...HELD },
      {
        ownerReview: {
          launcherId,
          persona: "runtime-owner",
          expectedWorkspace: "/workload/original",
          attempt: 0,
        },
      }
    );
    first.close();

    const second = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(second, runtime);
    const replacementAttempt = "33333333-3333-4333-8333-333333333333";
    runtime.launch.mockImplementationOnce(async () => {
      await second.begin("r1", replacementAttempt);
      throw new Error("recovered original failed");
    });
    const replacementQueued = Promise.withResolvers<string>();
    manager.setOwnerReviewFailureHandler(async (_id, _error, attempt) => {
      expect(attempt).toMatchObject({ launcherId, attempt: 0 });
      const replacement = await manager.createAgent(
        { ...HELD },
        { ownerReview: { ...attempt, attempt: 1, replaces: original.id } }
      );
      replacementQueued.resolve(replacement.id);
    });
    await second.release("r1", ATTEMPT, "committed");
    const replacementId = await replacementQueued.promise;
    await work.get(second)!.settled();
    expect(await statusOf(replacementId)).toBe("creating");
    second.close();

    const third = await openHolds();
    const finalRuntime = spyRuntime();
    finalRuntime.launch.mockRejectedValueOnce(
      new Error("recovered replacement failed")
    );
    const recovered = managerOn(third, finalRuntime);
    const reported = Promise.withResolvers<void>();
    const settled = vi.fn(
      async (
        id: string,
        _error: unknown,
        attempt: import("../../src/agents/manager.js").OwnerReviewAttempt
      ) => {
        expect(id).toBe(replacementId);
        expect(attempt).toMatchObject({
          launcherId,
          attempt: 1,
          replaces: original.id,
        });
        reported.resolve();
      }
    );
    recovered.setOwnerReviewFailureHandler(settled);
    const create = vi.spyOn(recovered, "createAgent");
    await third.release("r1", replacementAttempt, "committed");
    await work.get(third)!.settled();
    await reported.promise;
    expect(settled).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(finalRuntime.launch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { damaged: "missing", fails: false },
    { damaged: "missing", fails: true },
    { damaged: "json", fails: false },
    { damaged: "permissions", fails: false },
    { damaged: "json", fails: true },
    { damaged: "permissions", fails: true },
  ])(
    "continues a valid held assignment after restart with $damaged receipt (startup fails: $fails)",
    async ({ damaged, fails }) => {
      const first = await openHolds();
      const before = managerOn(first, spyRuntime());
      const launcher = await before.createAgent({ ...OTHER });
      await first.begin("r1", ATTEMPT);
      const original = await before.createAgent(
        { ...HELD, initialPrompt: "preserved assignment" },
        { ownerReview: { ...OWNER_REVIEW, launcherId: launcher.id } }
      );
      await pool.query(
        "UPDATE agents SET role = 'review', persona = 'runtime-owner', launched_by_agent_id = $2 WHERE id = $1",
        [original.id, launcher.id]
      );
      first.close();
      const receipt = path.join(
        testConfig(dir).agentStateRoot,
        "owner-review-attempts",
        `${original.id}.json`
      );
      if (damaged === "missing") await rm(receipt);
      else if (damaged === "json") await writeFile(receipt, "{ malformed");
      else await chmod(receipt, 0o644);
      const holds = await openHolds();
      const runtime = spyRuntime();
      if (fails)
        runtime.launch.mockRejectedValueOnce(new Error("startup failed"));
      const recovered = managerOn(holds, runtime);
      const reported =
        Promise.withResolvers<
          import("../../src/agents/manager.js").OwnerReviewAttempt
        >();
      const report = vi.fn(
        async (
          _id: string,
          _error: unknown,
          attempt: import("../../src/agents/manager.js").OwnerReviewAttempt
        ) => {
          reported.resolve(attempt);
        }
      );
      recovered.setOwnerReviewFailureHandler(report);
      const create = vi.spyOn(recovered, "createAgent");
      await holds.release("r1", ATTEMPT, "committed");
      await work.get(holds)!.settled();
      expect(runtime.launch).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
      if (fails) {
        expect(await statusOf(original.id)).toBe("error");
        expect(await reported.promise).toMatchObject({
          launcherId: launcher.id,
          recoveryReceiptUnavailable: true,
        });
        expect(runtime.prompt).not.toHaveBeenCalled();
      } else {
        expect(await statusOf(original.id)).toBe("running");
        expect(promptsFor(runtime, original.id)).toEqual([
          "preserved assignment",
        ]);
        expect(report).not.toHaveBeenCalled();
      }
    }
  );

  it("lets a stop during the hold cancel the launch", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    await holds.begin("r1", ATTEMPT);
    const held = await manager.createAgent({ ...HELD });

    const stopped = await manager.stopAgent(held.id);
    expect(stopped.status).toBe("stopped");
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(holds.counts("r1").launches).toBe(0);

    await holds.release("r1", ATTEMPT, "committed");
    await work.get(holds)!.settled();
    expect(launchesFor(runtime, held.id)).toHaveLength(0);
    expect(await statusOf(held.id)).toBe("stopped");
  });

  it("drops a held launch whose agent was archived before release", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    await holds.begin("r1", ATTEMPT);
    const held = await manager.createAgent({ ...HELD });
    // A cancellation that did not go through this manager: the row decides.
    await pool.query("UPDATE agents SET status = 'stopped' WHERE id = $1", [
      held.id,
    ]);
    await holds.release("r1", ATTEMPT, "committed");
    await work.get(holds)!.settled();
    expect(launchesFor(runtime, held.id)).toHaveLength(0);
  });

  it("re-holds a launch the fence refused instead of failing it", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    runtime.launch.mockImplementationOnce(async () => {
      // The fence closed after the launch left Dispatch.
      await holds.begin("r1", ATTEMPT);
      throw new RunnerUpdateFenced("The runner is updating.");
    });
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({
      ...HELD,
      initialPrompt: "refused once",
    });
    expect(await statusOf(agent.id)).toBe("creating");
    expect(holds.counts("r1").launches).toBe(1);

    await holds.release("r1", ATTEMPT, "fence_released");
    await work.get(holds)!.settled();
    expect(await statusOf(agent.id)).toBe("running");
    expect(launchesFor(runtime, agent.id)).toHaveLength(2);
    expect(
      promptsFor(runtime, agent.id).filter((p) => p.includes("refused once"))
    ).toHaveLength(1);
  });

  it("fails any other launch error under a hold, as before", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    runtime.launch.mockImplementationOnce(async () => {
      await holds.begin("r1", ATTEMPT);
      throw new Error("engine missing");
    });
    const manager = managerOn(holds, runtime);
    await expect(manager.createAgent({ ...HELD })).rejects.toThrow(
      "engine missing"
    );
    expect(holds.counts("r1").launches).toBe(0);
  });

  it("drops a held start whose agent was stopped before release", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    await manager.stopAgent(agent.id);
    await holds.begin("r1", ATTEMPT);
    await manager.startAgent(agent.id);
    await pool.query("UPDATE agents SET status = 'stopped' WHERE id = $1", [
      agent.id,
    ]);
    await holds.release("r1", ATTEMPT, "committed");
    await work.get(holds)!.settled();
    expect(launchesFor(runtime, agent.id)).toHaveLength(1);
    expect(await statusOf(agent.id)).toBe("stopped");
  });

  it("resumes a held start behind a stop already in its lifecycle", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    await manager.stopAgent(agent.id);
    await holds.begin("r1", ATTEMPT);
    await manager.startAgent(agent.id);
    // A stop that holds the agent's lifecycle across the release.
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let proceed!: () => void;
    manager.attachScheduleCancellation(async () => {
      entered();
      await new Promise<void>((resolve) => {
        proceed = resolve;
      });
    });
    const stop = manager.stopAgent(agent.id);
    await inside;
    const serialize = vi.spyOn(manager as any, "serializeLifecycle");
    await holds.release("r1", ATTEMPT, "committed");
    // Queued behind the stop before the stop may finish.
    expect(serialize).toHaveBeenCalledWith(agent.id, expect.any(Function));
    proceed();
    await stop;
    await work.get(holds)!.settled();
    expect(await statusOf(agent.id)).toBe("stopped");
    expect(launchesFor(runtime, agent.id)).toHaveLength(1);
  });

  it("fails a fence refusal with no hold on, as any launch error", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    runtime.launch.mockRejectedValueOnce(
      new RunnerUpdateFenced("The runner is updating.")
    );
    const manager = managerOn(holds, runtime);
    await expect(manager.createAgent({ ...HELD })).rejects.toThrow(
      "The runner is updating."
    );
  });

  it("re-holds a start the fence refused instead of failing it", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    await manager.stopAgent(agent.id);
    runtime.launch.mockImplementationOnce(async () => {
      await holds.begin("r1", ATTEMPT);
      throw new RunnerUpdateFenced("The runner is updating.");
    });
    expect((await manager.startAgent(agent.id)).status).toBe("creating");
    expect(holds.counts("r1").launches).toBe(1);
    await holds.release("r1", ATTEMPT, "committed");
    await work.get(holds)!.settled();
    expect(await statusOf(agent.id)).toBe("running");
    expect(launchesFor(runtime, agent.id)).toHaveLength(3);
  });

  it("lets an archive during the hold cancel the launch", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    await holds.begin("r1", ATTEMPT);
    const held = await manager.createAgent({ ...HELD });
    await manager.beginArchive(held.id);
    expect(holds.counts("r1").launches).toBe(0);
    await holds.release("r1", ATTEMPT, "committed");
    await work.get(holds)!.settled();
    expect(launchesFor(runtime, held.id)).toHaveLength(0);
  });

  it("holds an archive's runner teardown until release", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const held = await manager.createAgent({ ...HELD });
    await holds.begin("r1", ATTEMPT);
    await manager.beginArchive(held.id);
    let done = false;
    const archive = manager
      .executeArchive(held.id, {
        onPhaseChange: () => {},
        onComplete: () => {},
        onError: () => {},
      })
      .then(() => {
        done = true;
      });
    await Promise.race([work.get(holds)!.blocked, archive]);
    expect(done).toBe(false);
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(holds.counts("r1").stops).toBe(1);
    await holds.release("r1", ATTEMPT, "committed");
    await archive;
    expect(runtime.stop).toHaveBeenCalledWith(held.id, true);
  });

  it("names the runner path in prompt text and continues past a file it cannot put", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    const notes = path.join(dir, "notes.txt");
    const gone = path.join(dir, "gone.png");
    await writeFile(notes, "hello");
    await writeFile(gone, "png");
    const put = vi
      .spyOn(remote, "putFile")
      .mockImplementation(async (_placement, _agentId, name) => {
        if (name === "gone.png")
          throw new Error("Session file is unavailable (ENOENT).");
        return `/runner/files/${name}`;
      });
    onTestFinished(() => put.mockRestore());
    const prepared = await manager["preparePromptFiles"](
      agent.id,
      [
        {
          path: notes,
          mimeType: "text/plain",
          runnerName: "notes.txt",
        },
        {
          path: gone,
          mimeType: "image/png",
          runnerName: "gone.png",
        },
      ],
      `- file: ${notes} (text/plain)\n- file: ${gone} (image/png)`
    );
    expect(prepared).toEqual({
      images: [],
      text: `- file: /runner/files/notes.txt (text/plain)\n- file: ${gone} (image/png)`,
    });
    expect(put).toHaveBeenCalledTimes(2);
  });

  it("puts family references once per digest and recipient, and retries failed puts", async () => {
    const manager = managerOn(await openHolds(), spyRuntime());
    const parent = await manager.createAgent({ ...HELD });
    const child = await manager.createAgent({ ...HELD });
    const source = path.join(dir, "report.txt");
    const runnerFiles = await mkdtemp(path.join(dir, "runner-"));
    await writeFile(source, "first report");
    const put = vi
      .spyOn(remote, "putFile")
      .mockImplementation(async (_placement, agentId, name, file) => {
        const destination = path.join(runnerFiles, `${agentId}-${name}`);
        await writeFile(destination, await file.read());
        return destination;
      });
    onTestFinished(() => put.mockRestore());
    const deliver = (agent = parent) =>
      manager.deliverSessionFile(agent, source, "report.txt", "reference");

    const [first, repeat] = await Promise.all([deliver(), deliver()]);
    expect(repeat).toBe(first);
    expect(await readFile(first, "utf8")).toBe("first report");
    expect(put).toHaveBeenCalledTimes(1);
    expect(await deliver(child)).not.toBe(first);
    expect(put).toHaveBeenCalledTimes(2);

    await writeFile(source, "updated report");
    put.mockRejectedValueOnce(new Error("Put interrupted"));
    await expect(deliver()).rejects.toThrow("Put interrupted");
    const updated = await deliver();
    expect(updated).not.toBe(first);
    expect(await readFile(updated, "utf8")).toBe("updated report");
    expect(await readFile(first, "utf8")).toBe("first report");
    expect(put).toHaveBeenCalledTimes(4);
  });

  it("hands a task's attachments to a runner session and names them there in the first turn", async () => {
    const runtime = spyRuntime();
    const manager = managerOn(await openHolds(), runtime);
    const runnerFiles = await mkdtemp(path.join(dir, "runner-"));
    const shot = path.join(dir, "tasks", "tsk_1", "shot.png");
    const notes = path.join(dir, "tasks", "tsk_1", "notes.md");
    const image = Buffer.from("89504e470d0a1a0a", "hex");
    await mkdir(path.dirname(shot), { recursive: true });
    await writeFile(shot, image);
    await writeFile(notes, "context");
    const put = vi
      .spyOn(remote, "putFile")
      .mockImplementation(async (_placement, agentId, name, file) => {
        const destination = path.join(runnerFiles, `${agentId}-${name}`);
        await writeFile(destination, await file.read());
        return destination;
      });
    onTestFinished(() => put.mockRestore());
    const briefing = `Attachments:\n- shot.png (image/png) — ${shot}\n- notes.md (text/markdown) — ${notes}`;

    const agent = await manager.createAgent({
      ...HELD,
      initialPrompt: briefing,
      startupReferences: [
        { source: shot, name: "shot.png" },
        { source: notes, name: "notes.md" },
      ],
    });
    expect(promptsFor(runtime, agent.id)).toHaveLength(1);
    const digest = createHash("sha256").update(image).digest("hex");
    const opened = path.join(
      runnerFiles,
      `${agent.id}-reference-${digest}.png`
    );
    const [text] = promptsFor(runtime, agent.id);
    expect(text).toContain(`- shot.png (image/png) — ${opened}\n`);
    expect(text).not.toContain(shot);
    expect(text).not.toContain(notes);
    // The agent on the runner opens the image there, byte for byte.
    expect(await readFile(opened)).toEqual(image);
    // Named in the text only, never attached inline.
    expect(
      runtime.prompt.mock.calls.find(([id]) => id === agent.id)?.[3]
    ).toBeUndefined();
    expect(put).toHaveBeenCalledTimes(2);
  });

  it("keeps a held task launch's attachments across a restart and names them on the runner when released", async () => {
    const first = await openHolds();
    const before = spyRuntime();
    await first.begin("r1", ATTEMPT);
    const shot = path.join(dir, "tasks", "tsk_2", "shot.png");
    const image = Buffer.from("89504e470d0a1a0a", "hex");
    await mkdir(path.dirname(shot), { recursive: true });
    await writeFile(shot, image);
    const held = await managerOn(first, before).createAgent({
      ...HELD,
      initialPrompt: `Attachments:\n- shot.png (image/png) — ${shot}`,
      startupReferences: [{ source: shot, name: "shot.png" }],
    });
    expect(launchesFor(before, held.id)).toHaveLength(0);
    first.close();

    const holds = await openHolds();
    const runtime = spyRuntime();
    managerOn(holds, runtime);
    const runnerFiles = await mkdtemp(path.join(dir, "runner-"));
    const put = vi
      .spyOn(remote, "putFile")
      .mockImplementation(async (_placement, agentId, name, file) => {
        const destination = path.join(runnerFiles, `${agentId}-${name}`);
        await writeFile(destination, await file.read());
        return destination;
      });
    onTestFinished(() => put.mockRestore());
    await holds.release("r1", ATTEMPT, "committed");
    await work.get(holds)!.settled();
    expect(await statusOf(held.id)).toBe("running");
    const digest = createHash("sha256").update(image).digest("hex");
    const opened = path.join(runnerFiles, `${held.id}-reference-${digest}.png`);
    expect(promptsFor(runtime, held.id)).toEqual([
      expect.stringContaining(`- shot.png (image/png) — ${opened}`),
    ]);
    expect(promptsFor(runtime, held.id)[0]).not.toContain(shot);
    expect(await readFile(opened)).toEqual(image);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("waits out a fence that refuses a new host's files, then delivers them once", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    refuseNext.set("files.put", () =>
      holds.begin("r1", ATTEMPT).then(() => {})
    );
    let created = false;
    const creating = manager
      .createAgent({
        ...HELD,
        initialPrompt: "read it",
        initialFiles: [
          {
            fileName: "notes.txt",
            buffer: Buffer.from("hello"),
            source: "user",
            mimeType: "text/plain",
          },
        ],
      })
      .then((agent) => {
        created = true;
        return agent;
      });
    await Promise.race([work.get(holds)!.blocked, creating]);
    expect(holds.isHeld("r1")).toBe(true);
    expect(created).toBe(false);
    expect(runtime.stop).not.toHaveBeenCalled();
    await holds.release("r1", ATTEMPT, "committed");
    const agent = await creating;
    expect(await statusOf(agent.id)).toBe("running");
    expect(launchesFor(runtime, agent.id)).toHaveLength(1);
    expect(call.mock.calls.filter(([, op]) => op === "files.put")).toHaveLength(
      2
    );
    expect(
      promptsFor(runtime, agent.id).filter((p) => p.includes("read it"))
    ).toHaveLength(1);
  });

  it("holds a start and runs it with the saved session on release", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    await manager.stopAgent(agent.id);
    await holds.begin("r1", ATTEMPT);

    const started = await manager.startAgent(agent.id);
    expect(started.status).toBe("creating");
    expect(launchesFor(runtime, agent.id)).toHaveLength(1);

    await holds.release("r1", ATTEMPT, "committed");
    await work.get(holds)!.settled();
    expect(await statusOf(agent.id)).toBe("running");
    expect(launchesFor(runtime, agent.id).at(-1)).toEqual([
      expect.objectContaining({ resumeSessionId: "sess_1" }),
    ]);
  });

  it("holds a stop without touching the agent until release", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const held = await manager.createAgent({ ...HELD });
    const other = await manager.createAgent({ ...OTHER });
    await holds.begin("r1", ATTEMPT);

    let done = false;
    const stopping = manager.stopAgent(held.id).then(() => {
      done = true;
    });
    await manager.stopAgent(other.id);
    expect(runtime.stop).toHaveBeenCalledWith(other.id, false);
    await Promise.race([work.get(holds)!.blocked, stopping]);
    expect(done).toBe(false);
    expect(runtime.stop).not.toHaveBeenCalledWith(held.id, false);
    expect(await statusOf(held.id)).toBe("running");
    expect(holds.counts("r1").stops).toBe(1);

    await holds.release("r1", ATTEMPT, "committed");
    await stopping;
    expect(runtime.stop).toHaveBeenCalledWith(held.id, false);
    expect(await statusOf(held.id)).toBe("stopped");
  });

  it.each(["archiving", "stopped", "deleted"] as const)(
    "leaves an agent that became %s alone after a held stop",
    async (status) => {
      const holds = await openHolds();
      const runtime = spyRuntime();
      const manager = managerOn(holds, runtime);
      const agent = await manager.createAgent({ ...HELD });
      await holds.begin("r1", ATTEMPT);
      const stopping = manager.stopAgent(agent.id);
      const outcome = stopping.catch((err: Error) => err);
      await Promise.race([work.get(holds)!.blocked, outcome]);
      expect(holds.counts("r1").stops).toBe(1);
      if (status === "archiving") {
        vi.useFakeTimers();
        const archive = manager.beginArchive(agent.id, "keep");
        await vi.advanceTimersByTimeAsync(66_000);
        vi.useRealTimers();
        await archive;
      } else if (status === "deleted")
        await pool.query("UPDATE agents SET deleted_at = NOW() WHERE id = $1", [
          agent.id,
        ]);
      else
        await pool.query(
          "UPDATE agents SET status = 'stopped', last_error = 'newer' WHERE id = $1",
          [agent.id]
        );
      const before = (
        await pool.query("SELECT * FROM agents WHERE id = $1", [agent.id])
      ).rows[0];
      const queries = vi.spyOn(pool, "query");
      try {
        await holds.release("r1", ATTEMPT, "committed");
        if (status === "deleted")
          expect(await outcome).toMatchObject({ message: "Agent not found." });
        else expect(await outcome).toMatchObject({ status });
        expect(
          queries.mock.calls.some(
            ([sql]) => typeof sql === "string" && sql.includes("UPDATE agents")
          )
        ).toBe(false);
      } finally {
        queries.mockRestore();
      }
      expect(
        (await pool.query("SELECT * FROM agents WHERE id = $1", [agent.id]))
          .rows[0]
      ).toEqual(before);
      expect(runtime.stop).not.toHaveBeenCalled();
    }
  );

  it("does not mark an archiving agent stopped if a late launch hold exists", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    await holds.begin("r1", ATTEMPT);
    await manager.beginArchive(agent.id, "keep");
    await holds.holdLaunch("r1", {
      agentId: agent.id,
      kind: "start",
      launchId: ATTEMPT,
    });
    expect(await manager.stopAgent(agent.id)).toMatchObject({
      status: "archiving",
    });
    expect(await statusOf(agent.id)).toBe("archiving");
    expect(runtime.stop).not.toHaveBeenCalled();
  });

  it("queues a force stop behind an ordinary stop instead of swallowing its input", async () => {
    const runtime = spyRuntime();
    const manager = new AgentManager(pool, noopLogger, testConfig(dir), {
      runtime,
      remote,
    });
    const agent = await manager.createAgent({ ...HELD });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let finish!: () => void;
    runtime.stop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
          entered();
        })
    );
    const ordinary = manager.stopAgent(agent.id);
    await started;
    const forced = manager.stopAgent(agent.id, { force: true });
    finish();
    await ordinary;
    await forced;
    expect(runtime.stop.mock.calls.map(([, force]) => force)).toEqual([
      false,
      true,
    ]);
  });

  it.each([false, true])(
    "archives past a hung stop and fences its late write (reject=%s)",
    async (rejectStop) => {
      const runtime = spyRuntime();
      const manager = new AgentManager(pool, noopLogger, testConfig(dir), {
        runtime,
        remote,
      });
      const agent = await manager.createAgent({ ...HELD });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let finish!: () => void;
      runtime.stop.mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            finish = () =>
              rejectStop ? reject(new Error("late stop failure")) : resolve();
            entered();
          })
      );
      const stopping = manager.stopAgent(agent.id);
      await started;
      vi.useFakeTimers();
      const archived = manager.beginArchive(agent.id, "keep");
      await vi.advanceTimersByTimeAsync(65_999);
      expect(await statusOf(agent.id)).toBe("stopping");
      await vi.advanceTimersByTimeAsync(1);
      vi.useRealTimers();
      expect(await archived).toMatchObject({ status: "archiving" });
      finish();
      await stopping;
      expect(await statusOf(agent.id)).toBe("archiving");
    }
  );

  it("publishes stopping then stopped with no hold", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    const statuses: string[] = [];
    manager.onAgentUpdated((row) => {
      if (row.id === agent.id) statuses.push(row.status);
    });
    expect(await manager.stopAgent(agent.id)).toMatchObject({
      status: "stopped",
    });
    expect(statuses).toEqual(["stopping", "stopped"]);
    expect(runtime.stop).toHaveBeenCalledExactlyOnceWith(agent.id, false);
  });

  it("does not claim stopping if archive won after the post-hold read", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    const query = pool.query.bind(pool);
    const intercepted = vi.spyOn(pool, "query").mockImplementation((async (
      sql: string,
      values?: unknown[]
    ) => {
      if (values?.[0] === agent.id && values[1] === "stopping")
        await manager.beginArchive(agent.id, "keep");
      return query(sql, values);
    }) as typeof pool.query);
    try {
      expect(await manager.stopAgent(agent.id)).toMatchObject({
        status: "archiving",
      });
      expect(runtime.stop).not.toHaveBeenCalled();
    } finally {
      intercepted.mockRestore();
    }
  });

  it.each([false, true])(
    "preserves an archive claimed during runtime.stop (stop failed=%s)",
    async (fails) => {
      const holds = await openHolds();
      const runtime = spyRuntime();
      const manager = managerOn(holds, runtime);
      const agent = await manager.createAgent({ ...HELD });
      runtime.stop.mockImplementationOnce(async () => {
        await manager.beginArchive(agent.id, "keep");
        if (fails) throw new Error("stop failed");
      });
      expect(await manager.stopAgent(agent.id)).toMatchObject({
        status: "archiving",
      });
      expect(await statusOf(agent.id)).toBe("archiving");
    }
  );

  it("skips archive teardown if the agent was deleted during the hold", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    await holds.begin("r1", ATTEMPT);
    await manager.beginArchive(agent.id, "keep");
    const archiving = manager.executeArchive(agent.id, {
      onPhaseChange: vi.fn(),
      onComplete: vi.fn(),
      onError: vi.fn(),
    });
    await Promise.race([work.get(holds)!.blocked, archiving]);
    expect(holds.counts("r1").stops).toBe(1);
    await pool.query("UPDATE agents SET deleted_at = NOW() WHERE id = $1", [
      agent.id,
    ]);
    await holds.release("r1", ATTEMPT, "committed");
    await archiving;
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(runtime.discard).not.toHaveBeenCalled();
  });

  it("retries a refused stop hook once the drain is only waiting", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    refuseNext.set("checkout.read", async () => {
      await holds.begin("r1", ATTEMPT);
    });
    const stopping = manager.stopAgent(agent.id);
    await Promise.race([work.get(holds)!.blocked, stopping]);
    holds.setStopPhase("r1", ATTEMPT, "draining");
    expect(await stopping).toMatchObject({ status: "stopped" });
    expect(holds.isHeld("r1")).toBe(true);
  });

  it("skips retrying the refused stop hook after archive takes over", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const agent = await manager.createAgent({ ...HELD });
    refuseNext.set("checkout.read", async () => {
      await holds.begin("r1", ATTEMPT);
    });
    const stopping = manager.stopAgent(agent.id);
    await Promise.race([work.get(holds)!.blocked, stopping]);
    expect(holds.isHeld("r1")).toBe(true);
    vi.useFakeTimers();
    const archive = manager.beginArchive(agent.id, "keep");
    await vi.advanceTimersByTimeAsync(66_000);
    vi.useRealTimers();
    await archive;
    await holds.release("r1", ATTEMPT, "committed");
    expect(await stopping).toMatchObject({ status: "archiving" });
    const hookReads = call.mock.calls
      .filter(([, op]) => op === "checkout.read")
      .map(([, , input]) => input.target?.checkout);
    expect(hookReads.filter((checkout) => checkout === "launch")).toHaveLength(
      1
    );
    expect(runtime.stop).not.toHaveBeenCalled();
  });

  it.each([
    ["a stop", (manager: Manager, id: string) => manager.stopAgent(id)],
    [
      "an archive",
      async (manager: Manager, id: string) => {
        await manager.beginArchive(id, "keep");
        await manager.executeArchive(id, {
          onPhaseChange: () => {},
          onComplete: () => {},
          onError: () => {},
        });
      },
    ],
    [
      "a cascade",
      (manager: Manager, id: string) =>
        deleteAgentDirect((manager as any).archiveDeps(), id),
    ],
  ] as const)(
    "finishes the hook of %s that the fence landed in",
    async (_case, end) => {
      const holds = await openHolds();
      const runtime = spyRuntime();
      const manager = managerOn(holds, runtime);
      const agent = await manager.createAgent({ ...HELD });
      // The hold begins at `ready`, the fence straight after it.
      refuseNext.set("checkout.read", async () => {
        await holds.begin("r1", ATTEMPT);
      });
      const hookRequests = () =>
        call.mock.calls
          .filter(([, op]) => op === "checkout.read")
          .map(([, , input]) => input.target?.checkout);
      const ending = end(manager, agent.id);
      await Promise.race([work.get(holds)!.blocked, ending]);
      expect(holds.isHeld("r1")).toBe(true);
      expect(hookRequests()).toEqual(["launch"]);
      await holds.release("r1", ATTEMPT, "committed");
      await ending;
      expect(hookRequests()).toEqual(["launch", "launch", "moved"]);
    }
  );

  it("runs held launches at the bound when the hold is never released", async () => {
    const holds = await openHolds(300);
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const expired = Promise.withResolvers<string>();
    holds.onRelease(({ outcome }) => expired.resolve(outcome));
    // Otherwise the bound races the launch it is meant to hold.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await holds.begin("r1", ATTEMPT);
    const held = await manager.createAgent({ ...HELD });
    expect(launchesFor(runtime, held.id)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);
    vi.useRealTimers();
    expect(await expired.promise).toBe("expired");
    await work.get(holds)!.settled();
    expect(await statusOf(held.id)).toBe("running");
    expect(holds.isHeld("r1")).toBe(false);
    expect(launchesFor(runtime, held.id)).toHaveLength(1);
  });

  it("reports an update hold only for agents on the held runner", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const held = await manager.createAgent({ ...HELD });
    const other = await manager.createAgent({ ...OTHER });
    const local = await manager.createAgent({ cwd: dir, useWorktree: false });
    // A recorded path need not encode the runner.
    await pool.query("UPDATE agents SET cwd = '/checkout' WHERE id = $1", [
      held.id,
    ]);
    expect((await manager.getAgent(held.id))?.placement).toEqual({
      runner: "r1",
    });
    expect((await manager.getAgent(local.id))?.placement).toEqual({
      runner: defaultRunnerId(),
    });
    await holds.begin("r1", ATTEMPT);
    expect(await manager.isUpdateHeld(held.id)).toBe(true);
    expect(await manager.isUpdateHeld(other.id)).toBe(false);
    expect(await manager.isUpdateHeld(local.id)).toBe(false);
  });
});

describe("runner drain resume receipts", () => {
  it("protects the receipt at boot and never restarts a user-stopped, archived or deleted agent", async () => {
    const holds = await openHolds();
    const runtime = spyRuntime();
    const manager = managerOn(holds, runtime);
    const [resume, stopped, archived, deleted] = await Promise.all(
      Array.from({ length: 4 }, () => manager.createAgent({ ...HELD }))
    );
    const entries = await manager.updateResumeSnapshot([
      resume.id,
      stopped.id,
      archived.id,
      deleted.id,
    ]);
    await holds.begin("r1", ATTEMPT, { draining: true });
    const afterRestart = managerOn(holds, runtime);
    afterRestart.setRunnerDrainReceipt(
      "r1",
      entries.map(({ id }) => id)
    );
    expect((await afterRestart.restoreRunningAgents()).lost).toEqual([]);
    await afterRestart.reconcileAgentStatuses();
    expect(await statusOf(resume.id)).toBe("running");
    Object.assign(runtime, { runnerHostAlive: vi.fn(async () => false) });
    await afterRestart.stopAgent(stopped.id);
    await afterRestart.beginArchive(archived.id);
    await pool.query("UPDATE agents SET deleted_at = NOW() WHERE id = $1", [
      deleted.id,
    ]);
    runtime.launch.mockClear();
    for (const entry of entries)
      await afterRestart.resumeRunnerDrainHost("r1", ATTEMPT, entry);
    for (const entry of entries)
      await afterRestart.resumeRunnerDrainHost("r1", ATTEMPT, entry);
    expect(runtime.launch.mock.calls).toEqual([
      [
        expect.objectContaining({
          agentId: resume.id,
          launchId: ATTEMPT,
          resumeSessionId: resume.cliSessionId,
          requireResume: true,
        }),
      ],
    ]);
    expect(await statusOf(stopped.id)).toBe("stopped");
    expect(await statusOf(archived.id)).toBe("archiving");
    expect(await afterRestart.getAgent(deleted.id)).toBeNull();
    expect(holds.isHeld("r1")).toBe(true);
  });
});
