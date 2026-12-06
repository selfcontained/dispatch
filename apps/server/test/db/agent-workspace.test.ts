import { RunnerCallError } from "@dispatch/runner-protocol/contract";
/**
 * An agent that moves after launch (its own worktree, another repo) reports a
 * workspace. These run real git against temp repos and a real database: the
 * row, git_context and archive cleanup must all agree on what moved and what
 * Dispatch still owns.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Pool } from "pg";

import { runTestMigrations, setupTestDb, teardownTestDb } from "./setup.js";

import { startInProcessCheckoutRunner } from "../helpers/inprocess-checkout-runner.js";
import {
  sessionFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import type { CheckoutSession } from "@dispatch/runner-host";
import type { EnrolledFixture } from "../helpers/runner-host-public.js";
const probeGates = new Map<
  string,
  { promise: Promise<void>; entered(): void }
>();
const releaseOwnedCheckout = vi.fn(
  async (_input: { cwd: string; deleteBranch: boolean }) => ({ removed: true })
);
const { AgentManager } = await import("../helpers/agent-manager.js");
const BaseManager = AgentManager;
const { createMcpHandlers } = await import("../../src/server/mcp-handlers.js");
let publicRunner: Awaited<ReturnType<typeof startInProcessCheckoutRunner>>;
let rows: Partial<CheckoutSession>[];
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

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
    stdio: "ignore",
  });
}

let pool: Pool;
let manager: InstanceType<typeof AgentManager>;
let root: string;
let repo: string;
let launchWorktree: string;
let ownWorktree: string;
let otherRepo: string;

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
});
afterAll(async () => {
  await teardownTestDb();
});
beforeEach(async () => {
  await pool.query("DELETE FROM agents");
  releaseOwnedCheckout.mockClear();
  probeGates.clear();
  rows = [];
  root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "dispatch-agent-workspace-"))
  );
  repo = path.join(root, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  launchWorktree = path.join(root, "launch-wt");
  git(repo, "worktree", "add", "-q", "-b", "agt/launch", launchWorktree);
  ownWorktree = path.join(root, "own-wt");
  git(repo, "worktree", "add", "-q", "-b", "agt/own", ownWorktree);
  otherRepo = path.join(root, "other");
  await mkdir(otherRepo);
  git(otherRepo, "init", "-q", "-b", "main");
  git(otherRepo, "commit", "-q", "--allow-empty", "-m", "init");
  git(otherRepo, "checkout", "-q", "-b", "fix/wrong-repo");
  publicRunner = await startInProcessCheckoutRunner({
    agents: rows,
  });
  publicRunner.fixture.on("session.stop", async () => ({}));
  publicRunner.fixture.on("session.discard", async () => ({}));
  publicRunner.fixture.on("session.alive", async () => ({ state: "gone" }));
  const peer = publicRunner.session;
  const child = {
    ...peer,
    call: async (op, input, opts) => {
      if (op === "workspace.release") {
        const row = await manager.getAgent(
          String((input as { session: string }).session)
        );
        await releaseOwnedCheckout({
          cwd: row!.worktreePath!,
          deleteBranch: (input as { deleteBranch: boolean }).deleteBranch,
        });
      }
      const answer = await peer.call(op, input, opts);
      if (op === "git.context") {
        const cwd = (answer as { worktreePath: string }).worktreePath;
        const gate = probeGates.get(cwd);
        if (gate) {
          probeGates.delete(cwd);
          gate.entered();
          await gate.promise;
        }
      }
      return answer;
    },
  } as Runner;
  manager = new AgentManager(pool, noopLogger, {
    ...inertConfig,
    agentStateRoot: path.join(root, "state"),
  });
  manager.attachLocalRunner(() => child);
});
afterEach(async () => {
  await publicRunner?.stop();
  await rm(root, { recursive: true, force: true });
});

async function insertWorktreeAgent(
  id: string,
  worktreePath: string,
  branch: string
): Promise<void> {
  await pool.query(
    `INSERT INTO agents (id, name, status, cwd, launch_cwd, worktree_path, worktree_branch, base_branch)
     VALUES ($1, $1, 'stopped', $2, $3, $2, $4, 'main')`,
    [id, worktreePath, repo, branch]
  );
  rows.push({
    id,
    cwd: worktreePath,
    worktreePath,
    worktreeBranch: branch,
    baseBranch: "main",
    workspacePath: null,
  });
  await publicRunner.importAgents(rows);
  await publicRunner.session.call("workspace.describe", {
    session: sessionFromWire(id),
  });
  await manager.populateGitContext(id);
}

async function archive(id: string): Promise<void> {
  await manager.beginArchive(id, "force");
  await new Promise<void>((resolve, reject) => {
    void manager.executeArchive(id, {
      onPhaseChange: () => {},
      onComplete: resolve,
      onError: reject,
    });
  });
}

describe("setWorkspace", () => {
  it("follows the agent into another repo and back", async () => {
    await insertWorktreeAgent("agt_a", launchWorktree, "agt/launch");
    const published: string[] = [];
    manager.onAgentUpdated((agent) => {
      if (agent.id === "agt_a") published.push(agent.workspacePath ?? "home");
    });

    const moved = await manager.setWorkspace("agt_a", { path: otherRepo });
    expect(moved).toMatchObject({
      cwd: launchWorktree,
      worktreePath: launchWorktree,
      worktreeBranch: "agt/launch",
      workspacePath: otherRepo,
      workspaceBaseBranch: "main",
    });
    expect(moved.gitContext).toMatchObject({
      repoRoot: otherRepo,
      branch: "fix/wrong-repo",
      isWorktree: false,
    });

    const back = await manager.setWorkspace("agt_a", { path: null });
    expect(back.workspacePath).toBeNull();
    expect(back.workspaceBaseBranch).toBeNull();
    expect(back.gitContext).toMatchObject({
      repoRoot: repo,
      branch: "agt/launch",
      worktreePath: launchWorktree,
    });
    expect(published).toEqual([otherRepo, "home"]);
  });

  it("keeps the launch base for a worktree the agent made in the same repo", async () => {
    await insertWorktreeAgent("agt_a", launchWorktree, "agt/launch");
    const moved = await manager.setWorkspace("agt_a", { path: ownWorktree });
    expect(moved.workspacePath).toBe(ownWorktree);
    expect(moved.workspaceBaseBranch).toBe("main");
    expect(moved.gitContext).toMatchObject({
      branch: "agt/own",
      isWorktree: true,
    });
  });

  it.each(["stopped", "running"])(
    "persists a base-only update for a %s session",
    async (status) => {
      await insertWorktreeAgent("agt_base", launchWorktree, "agt/launch");
      await pool.query(
        "UPDATE agents SET base_branch = 'agt/launch', status = $1 WHERE id = 'agt_base'",
        [status]
      );
      await manager.setWorkspace("agt_base", {
        path: launchWorktree,
        baseBranch: "main",
      });
      expect(await manager.getAgent("agt_base")).toMatchObject({
        cwd: launchWorktree,
        worktreePath: launchWorktree,
        worktreeBranch: "agt/launch",
        baseBranch: "agt/launch",
        workspacePath: launchWorktree,
        workspaceBaseBranch: "main",
      });
      await expect(
        manager.setWorkspace("agt_base", {
          path: launchWorktree,
          baseBranch: "--all",
        })
      ).rejects.toMatchObject({ statusCode: 400 });
      expect((await manager.getAgent("agt_base"))?.workspaceBaseBranch).toBe(
        "main"
      );
    }
  );

  it("rejects a path that does not exist without touching the row", async () => {
    await insertWorktreeAgent("agt_a", launchWorktree, "agt/launch");
    await expect(
      manager.setWorkspace("agt_a", { path: path.join(root, "missing") })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect((await manager.getAgent("agt_a"))?.workspacePath).toBeNull();
  });
});

describe("set_workspace parity", () => {
  it("returns the same result shape for a local and a runner session", async () => {
    // A runner reply as the supervisor builds it with the shared git probe.
    const runnerReply = (body: Record<string, unknown>) => ({
      path: otherRepo,
      moved: true,
      origin: null,
      ...body,
    });
    // Git context is probed after a move, as for a local session.
    const context = {
      repoRoot: otherRepo,
      branch: "fix/wrong-repo",
      worktreePath: otherRepo,
      worktreeName: "other",
      isWorktree: false,
    };
    const call = vi.fn(async (_placement: unknown, op: string) =>
      op === "git.context"
        ? context
        : runnerReply({
            repositoryRoot: otherRepo,
            checkoutRoot: otherRepo,
            branch: "fix/wrong-repo",
          })
    );
    const remote = {
      call,
    } as unknown as EnrolledFixture;
    const runnerManager = new BaseManager(pool, noopLogger, inertConfig, {
      remote,
    });
    await insertWorktreeAgent("agt_local", launchWorktree, "agt/launch");
    await pool.query(
      `INSERT INTO agents (id, name, status, cwd, runner_id) VALUES ($1, $1, 'stopped', $2, 'runner-test')`,
      ["agt_runner", launchWorktree]
    );
    const handlers = (agentManager: InstanceType<typeof AgentManager>) =>
      createMcpHandlers({
        agentManager,
      } as unknown as Parameters<typeof createMcpHandlers>[0]);
    const move = { path: otherRepo, baseBranch: "main" };

    const local = await handlers(manager).setWorkspace("agt_local", move);
    const runner = await handlers(runnerManager).setWorkspace(
      "agt_runner",
      move
    );
    expect(local).toEqual({
      workspacePath: otherRepo,
      moved: true,
      repoRoot: otherRepo,
      branch: "fix/wrong-repo",
      baseBranch: "main",
    });
    expect(runner).toEqual(local);
    for (const baseBranch of [" release/2026.11 ", "refs/heads/main", "HEAD"]) {
      const input = { ...move, baseBranch };
      const nativeMove = await handlers(manager).setWorkspace(
        "agt_local",
        input
      );
      expect(nativeMove.baseBranch).toBe(baseBranch.trim());
      await expect(
        handlers(runnerManager).setWorkspace("agt_runner", input)
      ).resolves.toEqual(nativeMove);
    }

    call.mockClear();
    for (const baseBranch of ["--all", "has space", "topic..main"]) {
      const input = { ...move, baseBranch };
      await expect(
        handlers(manager).setWorkspace("agt_local", input)
      ).rejects.toMatchObject({ statusCode: 400 });
      await expect(
        handlers(runnerManager).setWorkspace("agt_runner", input)
      ).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(call).not.toHaveBeenCalled();
    expect((await manager.getAgent("agt_local"))?.workspaceBaseBranch).toBe(
      "HEAD"
    );
    expect(
      (await runnerManager.getAgent("agt_runner"))?.workspaceBaseBranch
    ).toBe("HEAD");

    call.mockResolvedValueOnce(
      runnerReply({
        path: path.join(otherRepo, "nested"),
        repositoryRoot: otherRepo,
        checkoutRoot: otherRepo,
        branch: "fix/wrong-repo",
      })
    );
    const reset = await runnerManager.setWorkspace("agt_runner", {
      path: null,
    });
    expect(reset.gitContext).toMatchObject({
      worktreePath: otherRepo,
      isWorktree: false,
    });

    // A selection may omit optional Git fields; the result
    // keeps its shape, and the Git facts come from the context probe.
    call.mockResolvedValueOnce(runnerReply({}));
    const legacy = await handlers(runnerManager).setWorkspace(
      "agt_runner",
      move
    );
    expect(Object.keys(legacy).sort()).toEqual(Object.keys(local).sort());
    expect(legacy).toMatchObject({
      repoRoot: otherRepo,
      branch: "fix/wrong-repo",
    });
  });
});

describe("git context refresh", () => {
  it("drops a probe of a workspace the agent has since moved out of", async () => {
    await insertWorktreeAgent("agt_r", launchWorktree, "agt/launch");
    await manager.setWorkspace("agt_r", { path: otherRepo });
    const published: Array<string | undefined> = [];
    manager.onAgentUpdated((agent) => {
      if (agent.id === "agt_r") published.push(agent.gitContext?.repoRoot);
    });

    // The old repo changes, so its late probe would be a real write.
    git(otherRepo, "checkout", "-q", "-b", "fix/moved-on");
    let release!: () => void;
    let entered!: () => void;
    const probing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    probeGates.set(otherRepo, {
      promise: new Promise<void>((r) => (release = r)),
      entered,
    });
    // A settled turn starts probing the old workspace...
    const stale = manager.populateGitContext("agt_r", {
      publishIfChanged: true,
    });
    await Promise.race([
      probing,
      stale.then(() => {
        throw new Error("Expected the old workspace probe to enter its gate");
      }),
    ]);
    // ...the agent moves before it finishes...
    await manager.setWorkspace("agt_r", { path: ownWorktree });
    // ...and the old probe lands last.
    release();
    await stale;

    const agent = await manager.getAgent("agt_r");
    expect(agent?.workspacePath).toBe(ownWorktree);
    expect(agent?.gitContext).toMatchObject({
      worktreePath: ownWorktree,
      branch: "agt/own",
    });
    expect(published).toEqual([repo]);
    git(otherRepo, "checkout", "-q", "fix/wrong-repo");
  });

  it("reads a managed worktree's branch live and publishes only on change", async () => {
    const wt = path.join(root, "switch-wt");
    git(repo, "worktree", "add", "-q", "-b", "agt/switch", wt);
    await insertWorktreeAgent("agt_s", wt, "agt/switch");
    const published: string[] = [];
    manager.onAgentUpdated((agent) => {
      if (agent.id === "agt_s") published.push(agent.gitContext?.branch ?? "");
    });

    await manager.populateGitContext("agt_s", { publishIfChanged: true });
    expect(published).toEqual([]);

    git(wt, "checkout", "-q", "-b", "agt/renamed");
    await manager.populateGitContext("agt_s", { publishIfChanged: true });
    expect(published).toEqual(["agt/renamed"]);
    // The recorded branch archive cleanup keys on is left alone.
    expect((await manager.getAgent("agt_s"))?.worktreeBranch).toBe(
      "agt/switch"
    );
  });
});

describe("archive with a moved workspace", () => {
  it("never removes a worktree the agent only moved into", async () => {
    await insertWorktreeAgent("agt_a", launchWorktree, "agt/launch");
    await manager.setWorkspace("agt_a", { path: ownWorktree });

    await archive("agt_a");

    const cleaned = releaseOwnedCheckout.mock.calls.map(
      (call) => (call as unknown as [{ cwd: string }])[0].cwd
    );
    expect(cleaned).toEqual([launchWorktree]);
  });

  it("spares a managed worktree another live agent has moved into", async () => {
    await insertWorktreeAgent("agt_owner", ownWorktree, "agt/own");
    await insertWorktreeAgent("agt_mover", launchWorktree, "agt/launch");
    await manager.setWorkspace("agt_mover", { path: ownWorktree });

    await archive("agt_owner");

    expect(releaseOwnedCheckout).not.toHaveBeenCalled();
  });

  it("spares it when the owner recorded the worktree through a symlink", async () => {
    // The owner's worktree_path keeps the spelling it was created under;
    // the mover's workspace is stored as the real path.
    const alias = `${root}-alias`;
    await symlink(root, alias);
    try {
      await insertWorktreeAgent(
        "agt_owner",
        path.join(alias, "own-wt"),
        "agt/own"
      );
      await insertWorktreeAgent("agt_mover", launchWorktree, "agt/launch");
      const mover = await manager.setWorkspace("agt_mover", {
        path: path.join(alias, "own-wt"),
      });
      expect(mover.workspacePath).toBe(ownWorktree);

      await archive("agt_owner");

      expect(releaseOwnedCheckout).not.toHaveBeenCalled();
    } finally {
      await rm(alias, { force: true });
    }
  });
});
