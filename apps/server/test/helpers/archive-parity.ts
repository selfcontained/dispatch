import {
  applied,
  displayPath,
  sessionFromWire,
  pathFromWire,
  RunnerCallError,
  type Runner,
} from "@dispatch/runner-protocol/contract";

import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  realpath,
  readdir,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";

import { startPublicRunner } from "./public-runner.js";
import { createInertRuntime } from "../../src/agents/runtime.js";
import {
  controllerPlacement,
  placementForRunner,
} from "./runner-host-public.js";
import type { ArchiveDeps } from "./archive.js";
import type {
  AgentRecord,
  WorktreeCleanupMode,
} from "../../src/agents/types.js";

export type Kind = "Local folder" | "Local repository" | "runner";
export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** App placements share a public host backend; enrolled storage proofs live in conformance. */
export async function archiveParityHarness() {
  const root = await realpath(await mkdtemp("/tmp/archive-parity-"));
  const home = join(root, "home"),
    source = join(root, "source"),
    bare = join(root, "origin.git");
  await mkdir(home);
  await mkdir(source);
  git(source, "init", "-q", "-b", "main");
  await writeFile(join(source, "base.txt"), "base\n");
  git(source, "add", ".");
  git(
    source,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-qm",
    "base"
  );
  for (const name of ["folder", "repository", "runner"])
    git(source, "branch", `user/${name}`);
  git(root, "clone", "--bare", "-q", source, bare);
  git(source, "remote", "add", "origin", bare);
  git(source, "fetch", "-q", "origin");
  const repository = "https://github.com/fixture/archive-parity";
  const config = join(home, "gitconfig");
  execFileSync("git", [
    "config",
    "--file",
    config,
    `url.file://${bare}.insteadOf`,
    repository,
  ]);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    GH_CONFIG_DIR: join(home, "gh"),
    XDG_CONFIG_HOME: join(home, "config"),
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  const local = await startPublicRunner({
    env: Object.fromEntries(
      Object.entries(env).filter(
        (x): x is [string, string] => typeof x[1] === "string"
      )
    ),
  });
  const remote = {
    connectionEpoch: () => 1,
    call: async (
      _id: string,
      op: Parameters<Runner["call"]>[0],
      input: never
    ) => local.lifecycle.connection()!.call(op, input),
  };
  let next = 0;
  return {
    root,
    async close() {
      await local.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    },
    async fixture(kind: Kind, existingBranch = false) {
      const id = `agt_parity${++next}`,
        session = sessionFromWire(id),
        branch = existingBranch
          ? `user/${kind === "Local folder" ? "folder" : kind === "Local repository" ? "repository" : "runner"}`
          : `parity/case${next}`;
      const runner = local.lifecycle.connection()!;
      const request = {
        session,
        source:
          kind === "Local folder"
            ? { directory: pathFromWire(source) }
            : {
                repository,
                checkout: {
                  kind: existingBranch ? ("branch" as const) : ("new" as const),
                  branch,
                },
              },
        ...(kind === "Local folder"
          ? {
              worktree: {
                name: id,
                branch,
                base: existingBranch ? branch : "main",
                create: !existingBranch,
                location: "sibling" as const,
              },
            }
          : {}),
        copyIgnored: [],
        installDependencies: false,
      };
      const prepared = applied(await runner.call("workspace.prepare", request));
      const dir = displayPath(prepared.path),
        common = git(
          dir,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir"
        );
      const agent = {
        id,
        name: id,
        type: "codex",
        status: "stopped",
        placement:
          kind === "runner"
            ? placementForRunner("parity-runner")
            : controllerPlacement(),
        cwd: dir,
        worktreePath: dir,
        worktreeBranch: branch,
        baseBranch: existingBranch ? branch : "main",
        workspacePath: null,
        launchCwd: dir,
        archivePhase: null,
        archiveCleanupMode: "auto",
        lastError: null,
      } as AgentRecord;
      let deleted = false,
        pending = false;
      const pool = {
        query: vi.fn(async (sql: string, values: unknown[] = []) => {
          if (sql.includes('AS "repositorySource"'))
            return {
              rows: [
                {
                  repositorySource: kind !== "Local folder",
                  preparationPending: false,
                  repositoryBranchCreated: !existingBranch,
                },
              ],
              rowCount: 1,
            };
          if (sql.includes("SET status = 'archiving'")) {
            agent.status = "archiving";
            agent.archiveCleanupMode = values[1] as WorktreeCleanupMode;
            return { rows: [{ id }], rowCount: 1 };
          }
          if (sql.includes("SET archive_cleanup_mode = 'keep'"))
            agent.archiveCleanupMode = "keep";
          if (sql.includes("SET deleted_at = NOW()")) {
            deleted = true;
            pending = values[1] === true;
          }
          return { rows: [], rowCount: 0 };
        }),
      };
      const errors: unknown[] = [];
      const deps = {
        pool,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        runtime: {
          ...createInertRuntime(),
          stop: async () => {
            await runner.call("session.stop", { session, force: true });
          },
          clearDeliveryState: async () => {},
        },
        ...(kind === "runner"
          ? { remote }
          : { localRunnerChild: () => local.lifecycle.connection()! }),
        diffStatsRefresher: null,
        getAgent: async () => agent,
        getRequiredAgent: async () => agent,
        setAgentStatus: async (_id: string, status: AgentRecord["status"]) => {
          agent.status = status;
        },
        beginStopStream: () => {},
        settleStream: async () => 0,
        setArchivePhase: async (
          _id: string,
          phase: AgentRecord["archivePhase"]
        ) => {
          agent.archivePhase = phase;
        },
      } as unknown as ArchiveDeps;
      return {
        kind,
        id,
        session,
        branch,
        dir,
        common,
        agent,
        deps,
        runner,
        errors,
        callbacks: {
          onPhaseChange: () => {},
          onComplete: () => {},
          onError: (err: unknown) => errors.push(err),
        },
        deleted: () => deleted,
        pending: () => pending,
        async retired() {
          try {
            await runner.call("workspace.describe", { session });
            return false;
          } catch (error) {
            if (error instanceof RunnerCallError && error.code === "not_found")
              return true;
            throw error;
          }
        },
        async cleanup() {
          if (existsSync(dir))
            execFileSync("git", [
              `--git-dir=${common}`,
              "worktree",
              "remove",
              "--force",
              dir,
            ]);
          execFileSync("git", [`--git-dir=${common}`, "branch", "-D", branch], {
            stdio: "ignore",
          });
        },
      };
    },
  };
}
