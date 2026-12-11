import {
  createRunnerDirectory,
  type RunnerLifecycle,
} from "@dispatch/runner-host";
import {
  hostPrivateState,
  hostEnginePorts,
} from "../helpers/runner-host-ports.js";
import { fixtureAssets } from "../fixtures/public-runner-config.js";
import { fileURLToPath } from "node:url";
import { testCheckoutRunners } from "../helpers/public-checkout-runner.js";
/**
 * A local launch that asked for its own worktree, interrupted by an app
 * restart before the worktree existed, then started again: Start finishes
 * that same checkout (same path, branch and base) in the local runner child.
 * A launch that asked for none is a direct launch, and stays one after the
 * restart. The child is the real socket server, core handlers, binding store
 * and `posix-user` workload in this process; the database is real.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import type { Pool } from "pg";

import { runTestMigrations, setupTestDb, teardownTestDb } from "./setup.js";

import { createInertRuntime } from "../../src/agents/runtime.js";
import type { AgentRuntime } from "../../src/agents/runtime.js";

const { AgentManager } = await import("../helpers/agent-manager.js");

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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

let pool: Pool;
let root: string;
let repo: string;
let state: string;
let lifecycle: RunnerLifecycle;

function config() {
  return {
    host: "127.0.0.1",
    port: 6767,
    databaseUrl: "",
    authToken: "test-token",
    filesRoot: path.join(root, "files"),
    agentStateRoot: state,
    dispatchBinDir: "/tmp",
    codexBin: "echo",
    claudeBin: "echo",
    opencodeBin: "echo",
    agentRuntime: "inert",
    tls: null,
  } satisfies import("../../src/config.js").AppConfig;
}

function runtime(): AgentRuntime {
  return {
    ...createInertRuntime(),
    tracksProcesses: () => true,
    launch: vi.fn(async () => ({ sessionId: "sess", resumed: false })),
    attach: vi.fn(async () => false),
    isAlive: vi.fn(async () => false),
  } as AgentRuntime;
}

/** A session to the child; `connected: false` is a child that never comes up. */
/** An app instance on the shared database, state root and child. */
async function app(connected: boolean) {
  const manager = new AgentManager(pool, noopLogger, config(), {
    runtime: runtime(),
  });
  if (connected) {
    manager.attachLocalRunner(() => lifecycle.connection());
  } else {
    const reads = testCheckoutRunners().child!()!;
    manager.attachLocalRunner(
      () =>
        ({
          ...reads,
          call: (op: string, input: unknown, options: unknown) =>
            op === "workspace.prepare"
              ? new Promise<never>(() => {}) // The first controller dies during this deliberately suspended preparation.
              : reads.call(op as never, input as never, options as never),
        }) as never
    );
  }
  return manager;
}

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "dispatch-worktree-restart-"))
  );
  state = path.join(root, "state");
  await mkdir(state);
  await mkdir(path.join(root, "files"));
  const home = path.join(root, "home");
  await mkdir(home);
  const configuration = path.join(root, "runner.json");
  await writeFile(
    configuration,
    JSON.stringify({
      env: {
        HOME: home,
        PATH: process.env.PATH,
        CODEX_HOME: path.join(home, ".codex"),
      },
    })
  );
  lifecycle = createRunnerDirectory({
    privateState: hostPrivateState,
    engines: hostEnginePorts,
    lifecycle: {
      pool,
      stateRoot: state,
      filesRoot: path.join(root, "files"),
      build: fixtureAssets.build,
      log: noopLogger,
      databaseReady: async () => {},
    },
  }).lifecycle!;
  await new Promise<void>((resolve) =>
    lifecycle.start({
      command: [
        process.env.BUN_BINARY ?? "bun",
        fileURLToPath(
          new URL("../fixtures/public-runner-entry.ts", import.meta.url)
        ),
        configuration,
        "local-runner",
      ],
      frozen: false,
      onReady: resolve,
    })
  );
});

afterAll(async () => {
  await lifecycle?.stop();
  await teardownTestDb();
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await pool.query("DELETE FROM agents");
  repo = path.join(root, `repo-${randomUUID().slice(0, 8)}`);
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
});

/** The row as Start left it. */
async function row(id: string) {
  return (
    await pool.query<{
      cwd: string;
      worktree_path: string | null;
      worktree_branch: string | null;
      base_branch: string | null;
      status: string;
    }>(
      "SELECT cwd, worktree_path, worktree_branch, base_branch, status FROM agents WHERE id = $1",
      [id]
    )
  ).rows[0]!;
}

it("finishes the worktree an interrupted create asked for, on Start after a restart", async () => {
  // The child never answers this instance: the app dies before the
  // worktree exists.
  const before = await app(false);
  const created = await before.createAgent(
    {
      cwd: repo,
      name: "Resume me",
      useWorktree: true,
      createNewBranch: true,
      baseBranch: "main",
    },
    { detachLaunch: true }
  );
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(
    "resume-me"
  );

  // Restarted: the row is restored as stopped, then started.
  const after = await app(true);
  await after.restoreRunningAgents();
  expect((await row(created.id)).status).toBe("stopped");
  await after.startAgent(created.id);

  const started = await row(created.id);
  expect(started.worktree_path).toBeTruthy();
  expect(started.worktree_path).not.toBe(repo);
  expect(started.worktree_branch).toBe(
    git(started.worktree_path!, "branch", "--show-current")
  );
  expect(started.base_branch).toBe("main");
  expect(git(repo, "worktree", "list", "--porcelain")).toContain(
    `worktree ${started.worktree_path}`
  );
  // Started again: the same checkout, no second worktree.
  await after.stopAgent(created.id);
  await after.startAgent(created.id);
  expect(await row(created.id)).toMatchObject({
    worktree_path: started.worktree_path,
    worktree_branch: started.worktree_branch,
    base_branch: "main",
  });
  expect(
    git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)
  ).toHaveLength(2);
});

it("keeps a direct launch direct across a restart", async () => {
  const before = await app(true);
  const created = await before.createAgent(
    { cwd: repo, name: "Direct", useWorktree: false },
    { detachLaunch: true }
  );
  const after = await app(true);
  await after.restoreRunningAgents();
  await after.startAgent(created.id);
  expect(await row(created.id)).toMatchObject({
    cwd: repo,
    worktree_path: null,
  });
  expect(
    git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)
  ).toHaveLength(1);
});
