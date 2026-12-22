/*
 * A Local launch from a repository-only project that fails before any
 * checkout exists (the requested base is not on the remote) leaves a row
 * with no folder. Archive must still preview and remove it: nothing to
 * remove in the preview, then the row, the preparation receipt and the
 * host state go. The database and the checkout handlers are real, called in-process.
 */
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { runTestMigrations, setupTestDb, teardownTestDb } from "./setup.js";
import { createInertRuntime } from "../../src/agents/runtime.js";
import type { AgentRuntime } from "../../src/agents/runtime.js";
import { removeHostState } from "../../src/files/session-directories.js";
import { runCommand } from "../../src/shared/lib/run-command.js";
import { startInProcessCheckoutRunner } from "../helpers/inprocess-checkout-runner.js";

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

const git = async (cwd: string, ...args: string[]) =>
  (await runCommand("git", ["-C", cwd, ...args])).stdout.trim();

let pool: Pool;
let root: string;
let state: string;
let child: Awaited<ReturnType<typeof startInProcessCheckoutRunner>>;
const repository = "https://github.com/fixture/hello-world";

beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
  await pool.query(
    "INSERT INTO projects (id, name, repo_root, repository) VALUES ('hello', 'Hello-World', NULL, $1)",
    [repository]
  );

  root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "repo-launch-failure-"))
  );
  state = path.join(root, "state");
  await mkdir(state);
  await mkdir(path.join(root, "files"));
  const source = path.join(root, "source");
  const remote = path.join(root, "remote.git");
  await mkdir(source);
  await git(source, "init", "-q", "-b", "master");
  await git(source, "config", "user.name", "Test");
  await git(source, "config", "user.email", "test@example.test");
  await writeFile(path.join(source, "README"), "hello\n");
  await mkdir(path.join(source, ".agents/personas"), { recursive: true });
  await writeFile(
    path.join(source, ".agents/personas/builder.md"),
    "---\nname: Builder\ndescription: Test builder\ntype: task\n---\nInert test builder.\n"
  );
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  await git(root, "clone", "-q", "--bare", source, remote);
  const config = path.join(root, "gitconfig");
  await runCommand("git", [
    "config",
    "--file",
    config,
    `url.file://${remote}.insteadOf`,
    repository,
  ]);
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  child = await startInProcessCheckoutRunner({
    stateRoot: state,
    installDependencies: async () => {},
  });
  child.fixture.on("session.stop", async () => ({}));
});

afterAll(async () => {
  await child?.stop();
  vi.unstubAllEnvs();
  await teardownTestDb();
  await rm(root, { recursive: true, force: true });
});

function manager() {
  const runtime = {
    ...createInertRuntime(),
    tracksProcesses: () => true,
    launch: vi.fn(async () => ({ sessionId: "sess", resumed: false })),
    attach: vi.fn(async () => false),
    isAlive: vi.fn(async () => false),
    // As the ACP runtime clears a stopped host's state.
    clearDeliveryState: vi.fn(async () => {}),
  } as AgentRuntime;
  const instance = new AgentManager(
    pool,
    noopLogger,
    {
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
      agentRuntime: "acp",
      tls: null,
    },
    { runtime }
  );
  instance.attachLocalRunner(() => child.session);
  return instance;
}

it("previews and archives a Local repository launch that failed before its checkout existed", async () => {
  const agents = manager();
  await expect(
    agents.createAgent({
      cwd: "",
      projectId: "hello",
      type: "codex",
      useWorktree: true,
      baseBranch: "main",
    })
  ).rejects.toThrow(/main/);
  const {
    rows: [failed],
  } = await pool.query<{ id: string; cwd: string; worktree_path: null }>(
    "SELECT id, cwd, worktree_path FROM agents WHERE deleted_at IS NULL"
  );
  expect(failed).toMatchObject({ cwd: "", worktree_path: null });

  const preview = await agents.checkArchivePreview(failed!.id);
  expect(preview).toMatchObject({
    worktreeStatus: null,
    cleanupDescriptions: [],
  });
  expect(preview).not.toHaveProperty("worktreeStatusUnreadable");

  await agents.beginArchive(failed!.id, "auto");
  const onError = vi.fn();
  await agents.executeArchive(failed!.id, {
    onPhaseChange: () => {},
    onComplete: () => {},
    onError,
  });
  expect(onError).not.toHaveBeenCalled();
  const {
    rows: [archived],
  } = await pool.query<{ deleted: boolean; cleanup: boolean }>(
    "SELECT deleted_at IS NOT NULL AS deleted, runner_cleanup_pending AS cleanup FROM agents WHERE id = $1",
    [failed!.id]
  );
  expect(archived).toEqual({ deleted: true, cleanup: false });
  expect(existsSync(path.join(state, failed!.id))).toBe(false);
  expect(
    (await readdir(state)).filter((name) => name.includes(failed!.id))
  ).toEqual([]);
});

it("launches two MCP builders from main into separate repository project worktrees", async () => {
  const { createMcpHandlers } =
    await import("../../src/server/mcp-handlers.js");
  await git(path.join(root, "remote.git"), "branch", "main", "master");
  const agents = manager();
  const caller = await agents.createAgent({
    name: "Caller",
    cwd: path.join(root, "source"),
    type: "codex",
    useWorktree: false,
  });
  const handlers = createMcpHandlers({
    pool,
    agentManager: agents,
    templateService: {},
    publishUiEvent: () => {},
    projectAgentForClient: (agent: unknown) => agent,
  } as any);
  const launch = (extra = {}) =>
    handlers.launchAgent(caller.id, {
      name: "Builder",
      prompt: "Inert test",
      projectId: "hello",
      child: false,
      persona: "builder",
      baseBranch: "main",
      ...extra,
    });
  const [first, second] = await Promise.all([launch(), launch()]);
  const a = await agents.getAgent(first.agentId);
  const b = await agents.getAgent(second.agentId);
  expect(a!.status).toBe("running");
  expect(b!.status).toBe("running");
  expect(a!.worktreePath).toBeTruthy();
  expect(b!.worktreePath).not.toBe(a!.worktreePath);
  expect(await git(a!.cwd, "branch", "--show-current")).not.toBe(
    await git(b!.cwd, "branch", "--show-current")
  );
  const named = await launch({ worktreeBranch: "topic" });
  expect((await agents.getAgent(named.agentId))!.worktreeBranch).toBe("topic");
  await expect(
    launch({ worktreeBranch: "ignored", createNewBranch: false })
  ).rejects.toThrow(/worktreeBranch requires/);
  const sessionHolder = await handlers.launchAgent(first.agentId, {
    name: "Session holder",
    prompt: "work",
    child: false,
    useWorktree: true,
    worktreeBranch: "session-topic",
  });
  await expect(
    launch({ createNewBranch: false, baseBranch: "session-topic" })
  ).rejects.toMatchObject({
    statusCode: 409,
    message: expect.stringContaining(sessionHolder.agentId),
  });
  const defaultHolder = await launch({
    createNewBranch: false,
    baseBranch: undefined,
  });
  await expect(
    launch({ createNewBranch: false, baseBranch: undefined })
  ).rejects.toMatchObject({
    statusCode: 409,
    message: expect.stringContaining(defaultHolder.agentId),
  });
  await git(path.join(root, "remote.git"), "branch", "race", "master");
  const race = await Promise.allSettled([
    launch({ createNewBranch: false, baseBranch: "race" }),
    launch({ createNewBranch: false, baseBranch: "race" }),
  ]);
  const winner = race.find((result) => result.status === "fulfilled");
  const loser = race.find((result) => result.status === "rejected");
  expect(winner).toBeDefined();
  expect(loser).toMatchObject({
    reason: {
      statusCode: 409,
      message: expect.stringContaining(
        winner!.status === "fulfilled" ? winner!.value.agentId : "missing"
      ),
    },
  });
  for (let i = 0; i < 2; i++) {
    const failed = await launch({
      createNewBranch: false,
      baseBranch: "missing",
    }).catch((error: Error) => error);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).not.toContain("is held by agent");
  }
  const held = await launch({ createNewBranch: false });
  await expect(launch({ createNewBranch: false })).rejects.toMatchObject({
    statusCode: 409,
    message: expect.stringContaining(held.agentId),
  });
  await expect(launch({ createNewBranch: false })).rejects.toThrow(
    /createNewBranch: true/
  );
  const retries = await Promise.allSettled([
    launch({ createNewBranch: false }),
    launch({ createNewBranch: false }),
  ]);
  for (const retry of retries)
    expect(retry).toMatchObject({
      status: "rejected",
      reason: {
        statusCode: 409,
        message: expect.stringContaining(held.agentId),
      },
    });
});
