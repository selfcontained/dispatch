/**
 * Verifies that archiving an agent's worktree only deletes the branch that
 * Dispatch created — never the user's pre-existing starting branch. This is
 * the safety net for the CRU-139 "managed worktree on an existing branch"
 * flow: if the agent was created with createNewBranch=false, the worktree is
 * on the user's own branch (e.g. main, feature/x), and archive cleanup must
 * not `git branch -D` it.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Pool } from "pg";

import { setupTestDb, teardownTestDb, runTestMigrations } from "./setup.js";

vi.mock("../../src/agents/lifecycle-hooks.js", () => ({
  runLifecycleHook: vi.fn().mockResolvedValue(undefined),
}));
import { runLifecycleHook } from "../../src/agents/lifecycle-hooks.js";

// Silence shell side effects (git, hooks) from AgentManager.
// A worktree is its own top level, as the local runner's removal checks.
vi.mock(
  "../../../../packages/runner/src/workload/shared/lib/run-command.js",
  () => import("../../src/shared/lib/run-command.js")
);
vi.mock("../../src/shared/lib/run-command.js", () => ({
  runCommand: vi.fn(async (_command: string, args: string[] = []) => ({
    exitCode: 0,
    stdout:
      args[0] === "-C" &&
      args[2] === "rev-parse" &&
      args[3] === "--show-toplevel"
        ? args[1]
        : "",
    stderr: "",
  })),
}));

vi.mock(
  "../../../../packages/runner/src/workload/agents/checkout-inspection.js",
  () => ({
    observeGitCheckout: vi.fn(async (path: string) => ({
      path,
      branch: null,
      stateId: "a".repeat(64),
      unmerged: false,
      changedFiles: [],
      uncommittedFiles: [],
    })),
  })
);

// Stub the worktree helpers so we can (a) skip real git work during archive
// and (b) observe what AgentManager asks us to do.
let fixtureRoot: string;

const cleanupGitWorktreeSpy = vi.fn(async () => ({
  repoRoot: "/tmp/repo",
  worktreePath: "/tmp/repo-wt",
  worktreeName: "repo-wt",
  branchName: null,
  baseBranch: "main",
  updatedBaseBranch: false,
  deletedBranch: false,
}));

vi.mock(
  "../../../../packages/runner/src/workload/shared/git/worktree.js",
  async () => {
    const actual = await vi.importActual<
      typeof import("../../../../packages/runner/src/workload/shared/git/worktree.js")
    >("../../../../packages/runner/src/workload/shared/git/worktree.js");
    return {
      ...actual,
      cleanupGitWorktree: cleanupGitWorktreeSpy,
      createGitWorktree: vi.fn(async (input) => ({
        repoRoot: "/tmp/repo",
        worktreePath: await mkdtemp(path.join(fixtureRoot, "worktree-")),
        worktreeName: "repo-wt",
        branchName:
          input.createNewBranch === false
            ? (input.baseBranch ?? "main")
            : (input.branchName ?? "work"),
        baseBranch: input.baseBranch ?? "main",
        baseRef: `origin/${input.baseBranch ?? "main"}`,
        baseSha: "deadbeef",
      })),
    };
  }
);

const { AgentManager: HostAgentManager, AgentError } =
  await import("../helpers/agent-manager.js");
const { withTestWorkspaceRunner } =
  await import("../helpers/test-workspace-runner.js");
const AgentManager = withTestWorkspaceRunner(HostAgentManager, {
  recordedArchiveFixture: true,
});

const { deleteAgentDirect } = await import("../../src/agents/archive.js");

let pool: Pool;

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

const inertConfig = {
  host: "127.0.0.1",
  port: 6767,
  databaseUrl: "",
  authToken: "test-token",
  filesRoot: "/tmp/dispatch-test-files",
  dispatchBinDir: "/tmp",
  codexBin: "echo",
  claudeBin: "echo",
  opencodeBin: "echo",
  agentRuntime: "inert",
  tls: null,
} satisfies import("../../src/config.js").AppConfig;

let manager: InstanceType<typeof AgentManager>;

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  fixtureRoot = await mkdtemp(
    path.join(tmpdir(), "dispatch-archive-worktree-")
  );
  manager = new AgentManager(pool, noopLogger, {
    ...inertConfig,
    agentStateRoot: path.join(fixtureRoot, "hosts"),
  });
});

afterAll(async () => {
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
  await teardownTestDb();
});

beforeEach(async () => {
  await pool.query("DELETE FROM files_seen");
  await pool.query("DELETE FROM files");
  await pool.query("DELETE FROM agents");
  cleanupGitWorktreeSpy.mockClear();
});

async function archive(id: string): Promise<void> {
  await manager.beginArchive(id, "force");
  await new Promise<void>((resolve, reject) => {
    void manager.executeArchive(id, {
      onPhaseChange: () => {},
      onComplete: () => resolve(),
      onError: (err) => reject(err),
    });
  });
}

describe("stop hook invocation counts", () => {
  beforeEach(() => vi.mocked(runLifecycleHook).mockClear());
  const stopCount = (id: string) =>
    vi
      .mocked(runLifecycleHook)
      .mock.calls.filter(
        ([stage, agent]) => stage === "stop" && agent.id === id
      ).length;

  it("does not repeat a completed stop when archived", async () => {
    const agent = await manager.createAgent({
      cwd: "/tmp",
      useWorktree: false,
    });
    await pool.query("UPDATE agents SET status='running' WHERE id=$1", [
      agent.id,
    ]);
    await manager.stopAgent(agent.id, {});
    expect(stopCount(agent.id)).toBe(1);
    await archive(agent.id);
    expect(stopCount(agent.id)).toBe(1);
  });

  it("runs stop once when archiving a running agent", async () => {
    const agent = await manager.createAgent({
      cwd: "/tmp",
      useWorktree: false,
    });
    await pool.query("UPDATE agents SET status='running' WHERE id=$1", [
      agent.id,
    ]);
    await archive(agent.id);
    expect(stopCount(agent.id)).toBe(1);
  });

  it("does not repeat a stopped child's hook during cascade", async () => {
    const parent = await manager.createAgent({
      cwd: "/tmp",
      useWorktree: false,
    });
    const child = await manager.createAgent({
      cwd: "/tmp",
      useWorktree: false,
      parentAgentId: parent.id,
    });
    await pool.query("UPDATE agents SET status='running' WHERE id=ANY($1)", [
      [parent.id, child.id],
    ]);
    await manager.stopAgent(child.id, {});
    expect(stopCount(child.id)).toBe(1);
    await archive(parent.id);
    expect(stopCount(parent.id)).toBe(1);
    expect(stopCount(child.id)).toBe(1);
  });

  it.each([true, false])(
    "direct delete after stop=%s runs stop once",
    async (stopFirst) => {
      const agent = await manager.createAgent({
        cwd: "/tmp",
        useWorktree: false,
      });
      await pool.query("UPDATE agents SET status='running' WHERE id=$1", [
        agent.id,
      ]);
      if (stopFirst) await manager.stopAgent(agent.id, {});
      await deleteAgentDirect(manager["archiveDeps"](), agent.id);
      expect(stopCount(agent.id)).toBe(1);
    }
  );
});

describe("archive branch cleanup", () => {
  it("archives a child's reviewers before cleaning their shared checkout and spares independent launches", async () => {
    const root = await manager.createAgent({ cwd: "/tmp", useWorktree: false });
    const child = await manager.createAgent({
      cwd: "/tmp",
      parentAgentId: root.id,
      useWorktree: true,
    });
    const reviewer = await manager.createAgent({
      cwd: "/tmp",
      parentAgentId: root.id,
      launchedByAgentId: child.id,
      role: "review",
      useWorktree: false,
    });
    await pool.query("UPDATE agents SET cwd=$1, status='running' WHERE id=$2", [
      child.worktreePath,
      reviewer.id,
    ]);
    const independent = await manager.createAgent({
      cwd: "/tmp",
      launchedByAgentId: child.id,
      useWorktree: false,
    });
    let reviewerDeletedAtCleanup = false;
    cleanupGitWorktreeSpy.mockImplementationOnce(async () => {
      reviewerDeletedAtCleanup = Boolean(
        (
          await pool.query("SELECT deleted_at FROM agents WHERE id=$1", [
            reviewer.id,
          ])
        ).rows[0].deleted_at
      );
      return {
        repoRoot: "/tmp/repo",
        worktreePath: child.worktreePath!,
        worktreeName: "test",
        branchName: null,
        baseBranch: "main",
        updatedBaseBranch: false,
        deletedBranch: false,
      };
    });
    await archive(child.id);
    expect(reviewerDeletedAtCleanup).toBe(true);
    expect(
      (
        await pool.query("SELECT deleted_at FROM agents WHERE id=$1", [
          independent.id,
        ])
      ).rows[0].deleted_at
    ).toBeNull();
  });
  it("preserves the user's branch when the worktree was started on it (createNewBranch=false)", async () => {
    const agent = await manager.createAgent({
      cwd: "/tmp",
      useWorktree: true,
      createNewBranch: false,
      baseBranch: "feature/x",
    });

    // AgentManager records worktree_branch === base_branch for this flow.
    expect(agent.worktreeBranch).toBe("feature/x");
    expect(agent.baseBranch).toBe("feature/x");

    await archive(agent.id);

    expect(cleanupGitWorktreeSpy).toHaveBeenCalledTimes(1);
    expect(cleanupGitWorktreeSpy.mock.calls[0][0]).toMatchObject({
      deleteBranch: false,
      force: true,
    });
  });

  it("deletes the dispatch-created branch when archiving an agent that forked a new branch", async () => {
    const agent = await manager.createAgent({
      cwd: "/tmp",
      useWorktree: true,
      createNewBranch: true,
      baseBranch: "main",
      worktreeBranch: "feat/auto-generated",
    });

    expect(agent.worktreeBranch).toBe("feat/auto-generated");
    expect(agent.baseBranch).toBe("main");

    await archive(agent.id);

    expect(cleanupGitWorktreeSpy).toHaveBeenCalledTimes(1);
    expect(cleanupGitWorktreeSpy.mock.calls[0][0]).toMatchObject({
      deleteBranch: true,
      force: true,
    });
  });

  it.each(["  feature/x  ", "  origin/feature/x  "])(
    "normalizes base %s so archive preserves the user-owned branch",
    async (baseBranch) => {
      // Regression: persisting `input.baseBranch` raw while the worktree branch
      // gets trimmed makes the archive heuristic falsely classify the user's
      // branch as Dispatch-owned. Normalizing both sides up front fixes it.
      const agent = await manager.createAgent({
        cwd: "/tmp",
        useWorktree: true,
        createNewBranch: false,
        baseBranch,
      });

      expect(agent.baseBranch).toBe("feature/x");
      expect(agent.worktreeBranch).toBe("feature/x");

      await archive(agent.id);

      expect(cleanupGitWorktreeSpy).toHaveBeenCalledTimes(1);
      expect(cleanupGitWorktreeSpy.mock.calls[0][0]).toMatchObject({
        deleteBranch: false,
        force: true,
      });
    }
  );

  it("rejects baseBranch values containing shell metacharacters (review #1158)", async () => {
    await expect(
      manager.createAgent({
        cwd: "/tmp",
        useWorktree: true,
        createNewBranch: false,
        baseBranch: 'main"; touch /tmp/pwned; #',
      })
    ).rejects.toBeInstanceOf(AgentError);
  });

  it("rejects worktreeBranch values containing shell metacharacters (review #1158)", async () => {
    await expect(
      manager.createAgent({
        cwd: "/tmp",
        useWorktree: true,
        createNewBranch: true,
        worktreeBranch: "feat$(rm -rf /)",
      })
    ).rejects.toBeInstanceOf(AgentError);
  });

  it("fails the agent with a clear last_error when worktree creation fails on the inert path (review #1160)", async () => {
    const worktreeMod =
      await import("../../../../packages/runner/src/workload/shared/git/worktree.js");
    vi.mocked(worktreeMod.createGitWorktree).mockRejectedValueOnce(
      new worktreeMod.GitWorktreeError(
        "branch 'feature/x' is already checked out at /tmp/other",
        409
      )
    );

    try {
      await manager.createAgent({
        cwd: "/tmp",
        useWorktree: true,
        createNewBranch: false,
        baseBranch: "feature/x",
      });
      expect.unreachable("createAgent should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(AgentError);
      expect((err as InstanceType<typeof AgentError>).statusCode).toBe(409);
      expect((err as Error).message).toContain("Worktree creation failed");
    }

    // The agent row exists, is in a terminal "stopped" state, and carries
    // the failure reason in last_error so the UI can surface it.
    const rows = await pool.query(
      "SELECT status, last_error FROM agents WHERE last_error IS NOT NULL"
    );
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0].status).toBe("stopped");
    expect(rows.rows[0].last_error).toContain("Worktree creation failed");
    expect(rows.rows[0].last_error).toContain("already checked out");

    // Crucially: cleanupGitWorktree was NOT called, since the worktree was
    // never created in the first place.
    expect(cleanupGitWorktreeSpy).not.toHaveBeenCalled();
  });

  it("deletes the branch for legacy agents where baseBranch is unset (no confident way to tell otherwise)", async () => {
    // Older records created before CRU-139 don't have base_branch populated.
    // The cleanup heuristic should still delete the branch in that case so the
    // pre-existing behavior is preserved for old rows.
    const agent = await manager.createAgent({
      cwd: "/tmp",
      useWorktree: true,
      createNewBranch: true,
      worktreeBranch: "legacy/branch",
    });

    // Force base_branch to NULL to simulate a pre-migration row.
    await pool.query("UPDATE agents SET base_branch = NULL WHERE id = $1", [
      agent.id,
    ]);

    await archive(agent.id);

    expect(cleanupGitWorktreeSpy).toHaveBeenCalledTimes(1);
    expect(cleanupGitWorktreeSpy.mock.calls[0][0]).toMatchObject({
      deleteBranch: true,
      force: true,
    });
  });
});
