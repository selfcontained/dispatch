import {
  applied,
  sessionFromWire,
  displayPath,
} from "@dispatch/runner-protocol/contract";
import {
  createRepositorySource,
  publishRepository,
} from "./helpers/real-repository.js";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";

import {
  beginArchive,
  executeArchive,
  deleteAgentDirect,
  type ArchiveDeps,
} from "./helpers/archive.js";
import { createInertRuntime } from "../src/agents/runtime.js";
import type { AgentRecord, WorktreeCleanupMode } from "../src/agents/types.js";
import { defaultRunnerPlacement } from "./helpers/runner-host-public.js";
import { runCommand } from "../src/shared/lib/run-command.js";
import { startInProcessCheckoutRunner } from "./helpers/inprocess-checkout-runner.js";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const git = async (cwd: string, ...args: string[]) =>
  (await runCommand("git", ["-C", cwd, ...args])).stdout;

async function fixture(
  options: { interrupt?: boolean; existingBranch?: boolean; pool?: Pool } = {}
) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "local-repo-interrupted-"))
  );
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const { source, remote, hosts, hookLog } = await createRepositorySource(root);
  const { repository, config } = await publishRepository(root, source, remote);
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  const publicChild = await startInProcessCheckoutRunner({ stateRoot: hosts });
  publicChild.fixture.on("session.stop", async () => ({}));
  publicChild.fixture.on("session.discard", async () => ({}));
  publicChild.fixture.on("session.alive", async () => ({ state: "gone" }));
  cleanups.push(() => publicChild.stop());
  const child = {
    ...publicChild,
    session: {
      ...publicChild.session,
      call: ((op, input, opts) => {
        if (options.interrupt && op === "workspace.describe")
          throw new RunnerCallError({
            code: "not_found",
            message: "Preparation is recorded as pending",
          });
        return publicChild.session.call(op, input, opts);
      }) as typeof publicChild.session.call,
    },
  };
  const session = sessionFromWire("agt_archive_repository");
  const branch = options.existingBranch ? "main" : "feature/archive";
  const abort = new AbortController();
  const preparation = child.session
    .call(
      "workspace.prepare",
      {
        session,
        source: {
          repository,
          checkout: options.existingBranch
            ? { kind: "branch", branch }
            : { kind: "new", branch },
        },
        copyIgnored: [],
        installDependencies: false,
      },
      { signal: abort.signal }
    )
    .then(applied);
  const checkout = displayPath((await preparation).path);
  const agent = {
    id: String(session),
    type: "codex",
    status: "stopped",
    placement: defaultRunnerPlacement(),
    cwd: options.interrupt ? "" : checkout,
    worktreePath: options.interrupt ? null : checkout,
    worktreeBranch: options.interrupt ? null : branch,
    baseBranch: options.interrupt ? null : "main",
    workspacePath: null,
    launchCwd: options.interrupt ? "" : checkout,
    setupPhase: options.interrupt ? "deps" : null,
    archivePhase: null,
    archiveCleanupMode: "auto",
    lastError: null,
  } as AgentRecord;
  if (options.pool) {
    await options.pool.query(
      `INSERT INTO agents (id, name, type, status, cwd, setup_phase, runner_preparation)
       VALUES ($1, $1, 'codex', 'stopped', '', 'deps', $2::jsonb)`,
      [
        agent.id,
        JSON.stringify({
          source: {
            repository,
            checkout: {
              kind: options.existingBranch ? "branch" : "new",
              branch,
            },
          },
          copyIgnored: [],
          installDependencies: true,
          pending: true,
        }),
      ]
    );
  }
  let deleted = false;
  const events: string[] = [];
  const pool = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      const actual = options.pool
        ? await options.pool.query(sql, values)
        : undefined;
      if (sql.includes('AS "repositorySource"'))
        return (
          actual ?? {
            rows: [
              {
                repositorySource: true,
                preparationPending: Boolean(options.interrupt),
                repositoryBranchCreated: !options.existingBranch,
              },
            ],
            rowCount: 1,
          }
        );
      if (sql.includes("SET status = 'archiving'")) {
        agent.status = "archiving";
        agent.archiveCleanupMode = values[1] as WorktreeCleanupMode;
        return actual ?? { rows: [{ id: agent.id }], rowCount: 1 };
      }
      if (sql.includes("SET archive_cleanup_mode = 'keep'"))
        agent.archiveCleanupMode = "keep";
      if (sql.includes("SET deleted_at = NOW()")) {
        deleted = true;
        events.push("deleted");
      }
      return actual ?? { rows: [], rowCount: 0 };
    }),
  };
  const runtime = {
    ...createInertRuntime(),
    stop: vi.fn(async () => {
      await child.session.call("session.stop", { session, force: true });
      events.push("stop");
    }),
    discard: vi.fn(async () => {
      events.push("discard");
      await child.session.call("session.discard", { session });
    }),
    clearDeliveryState: vi.fn(async () => {
      events.push("clear-state");
    }),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const deps = {
    pool,
    logger,
    runtime,
    localRunnerChild: () => child.session,
    diffStatsRefresher: null,
    getAgent: async () => agent,
    getRequiredAgent: async () => agent,
    setAgentStatus: async (_id, status, lastError) => {
      agent.status = status;
      agent.lastError = lastError;
    },
    beginStopStream: vi.fn(),
    settleStream: async () => 0,
    setArchivePhase: async (_id, phase) => {
      agent.archivePhase = phase;
      events.push(phase);
    },
  } as unknown as ArchiveDeps;
  const callbacks = {
    onPhaseChange: vi.fn(),
    onComplete: vi.fn(),
    onError: vi.fn(),
  };
  const roots = await publicChild.session.call("git.roots", {
    target: { session },
  });
  return {
    root,
    hosts,
    child,
    session,
    agent,
    checkout,
    clone: displayPath(roots.repositoryRoot!),
    branch,
    hookLog,
    deps,
    callbacks,
    runtime,
    events,
    deleted: () => deleted,
  };
}

it.each([false, true])(
  "archives a row recorded as interrupted during dependency installation (existing branch=%s)",
  async (existingBranch) => {
    const f = await fixture({ interrupt: true, existingBranch });
    expect(
      (await f.child.session.call("session.alive", { session: f.session }))
        .state
    ).toBe("gone");
    expect(f.agent.worktreePath).toBeNull();
    expect(existsSync(f.checkout)).toBe(true);
    await beginArchive(f.deps, f.agent.id, "force");
    await executeArchive(f.deps, f.agent.id, f.callbacks);
    expect(f.callbacks.onError).not.toHaveBeenCalled();
    expect(
      f.child.fixture.calls.filter(({ op }) => op === "checkout.exec")
    ).toEqual([]);
    expect(f.deleted()).toBe(true);
    expect(existsSync(f.checkout)).toBe(false);
    expect(existsSync(f.hookLog)).toBe(false);
    expect(await git(f.clone, "worktree", "list", "--porcelain")).not.toContain(
      `worktree ${f.checkout}\n`
    );
    expect(await git(f.clone, "branch", "--list", f.branch)).toBe(
      existingBranch ? "main" : ""
    );
  }
);

it.each(["archive", "cascade", "keep", "pending"])(
  "settles the real database's preparation marker after interrupted %s cleanup",
  async (mode) => {
    const { setupTestDb, runTestMigrations, teardownTestDb } =
      await import("./db/setup.js");
    const pool = await setupTestDb();
    try {
      await runTestMigrations();
      const f = await fixture({ interrupt: true, pool });
      if (mode === "pending") f.deps.localRunnerChild = () => undefined;
      if (mode === "cascade") await deleteAgentDirect(f.deps, f.agent.id);
      else {
        await beginArchive(
          f.deps,
          f.agent.id,
          mode === "keep" ? "keep" : "force"
        );
        await executeArchive(f.deps, f.agent.id, f.callbacks);
        expect(f.callbacks.onError).not.toHaveBeenCalled();
      }
      const {
        rows: [row],
      } = await pool.query(
        `SELECT deleted_at IS NOT NULL AS deleted, runner_cleanup_pending AS cleanup,
              runner_preparation ? 'pending' AS pending
       FROM agents WHERE id = $1`,
        [f.agent.id]
      );
      expect(
        f.child.fixture.calls.filter(({ op }) => op === "checkout.exec")
      ).toEqual([]);
      expect(row).toEqual({
        deleted: true,
        cleanup: mode === "pending",
        pending: mode === "pending",
      });
      expect(existsSync(f.checkout)).toBe(
        mode === "keep" || mode === "pending"
      );
    } finally {
      await teardownTestDb();
    }
  }
);
