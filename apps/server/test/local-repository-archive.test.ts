import {
  applied,
  sessionFromWire,
  displayPath,
} from "@dispatch/runner-protocol/contract";
import {
  createRepositorySource,
  publishRepository,
} from "./helpers/real-repository.js";
import {
  resolveSavedTarget,
  savedLaunchTarget,
} from "./helpers/runner-host-public.js";
import {
  readAgentStats,
  readAgentView,
  inspectAgentCheckout,
} from "./helpers/public-checkout-runner.js";
import { runnerDirectory } from "./helpers/runner-host-public.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import {
  beginArchive,
  executeArchive,
  deleteAgentDirect,
  type ArchiveDeps,
} from "./helpers/archive.js";
import { createInertRuntime } from "../src/agents/runtime.js";
import type { AgentRecord, WorktreeCleanupMode } from "../src/agents/types.js";
import { controllerPlacement } from "./helpers/runner-host-public.js";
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
  options: {
    install?: "done";
    interrupt?: boolean;
    pickBranches?: boolean;
    defaultBranch?: string;
  } = {}
) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "local-repo-archive-"))
  );
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const { source, remote, hosts, hookLog } = await createRepositorySource(
    root,
    options.defaultBranch
  );
  if (options.install) {
    await writeFile(
      path.join(source, "package.json"),
      JSON.stringify({
        name: "offline-install",
        version: "1.0.0",
        scripts: { postinstall: "sh fixture-install.sh" },
      })
    );
    await writeFile(
      path.join(source, "package-lock.json"),
      JSON.stringify({
        name: "offline-install",
        version: "1.0.0",
        lockfileVersion: 3,
        packages: { "": { name: "offline-install", version: "1.0.0" } },
      })
    );
    await writeFile(
      path.join(source, "fixture-install.sh"),
      "printf 'local install\\n' > .dependency-step\n"
    );
    await writeFile(
      path.join(source, ".gitignore"),
      ".dependency-step\n.dependency-pid\nnode_modules/\n"
    );
  }
  const { repository, config } = await publishRepository(root, source, remote);
  const home = path.join(root, "home");
  await mkdir(home);
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  const publicChild = await startInProcessCheckoutRunner({
    stateRoot: hosts,
    execute: async (input) => {
      // The actual command manifest/guard and selected directory are validated
      // by the core before this execution boundary is reached.
      expect(input.argv.slice(0, 4)).toEqual([
        "sh",
        "-c",
        'printf "%s\\n" "$1" >> "$2"',
        "sh",
      ]);
      expect(input.directory).toBe(checkout);
      expect(input.env.DISPATCH_AGENT_ID).toBe("agt_archive_repository");
      const [hook, log] = input.argv.slice(4);
      expect(["stop", "archive"]).toContain(hook);
      expect(log).toBe(hookLog);
      const previous = await readFile(hookLog, "utf8").catch(() => "");
      await writeFile(hookLog, previous + hook + "\n");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    installDependencies: async (directory, report) => {
      expect(options.install).toBe("done");
      expect(
        await readFile(path.join(directory, "package.json"), "utf8")
      ).toContain("offline-install");
      await writeFile(
        path.join(directory, ".dependency-step"),
        "local install\n"
      );
      await report({
        status: "done",
        detail: "Scripted fixture dependencies installed",
      });
    },
  });
  publicChild.fixture.on("session.stop", async () => ({}));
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
  if (options.pickBranches) {
    const project = resolveSavedTarget("", {
      runner: "local",
      projectId: "fixture-project",
    });
    const selected = savedLaunchTarget({ ...project, useWorktree: true });
    expect(selected).toMatchObject({
      cwd: "",
      projectId: "fixture-project",
      repository: {},
    });
    expect(
      (await child.session.call("git.branches", { target: { repository } }))
        .branches
    ).toContain(options.defaultBranch ?? "main");
  }
  const session = sessionFromWire("agt_archive_repository");
  const controller = new AbortController();
  const steps: Array<{ phase: string; status?: string; detail?: string }> = [];
  const preparation = child.session
    .call(
      "workspace.prepare",
      {
        session,
        source: {
          repository,
          checkout: { kind: "new", branch: "feature/archive" },
        },
        copyIgnored: [],
        installDependencies: Boolean(options.install),
      },
      { signal: controller.signal, onEvent: (event) => steps.push(event) }
    )
    .then(applied);
  const prepared = await preparation;
  const checkout = displayPath(prepared.path);
  const agent = {
    id: String(session),
    type: "codex",
    status: "stopped",
    placement: controllerPlacement(),
    cwd: options.interrupt ? "" : checkout,
    worktreePath: options.interrupt ? null : checkout,
    worktreeBranch: "feature/archive",
    baseBranch: "main",
    workspacePath: null,
    launchCwd: checkout,
    archivePhase: null,
    archiveCleanupMode: "auto",
    lastError: null,
  } as AgentRecord;
  let deleted = false;
  const events: string[] = [];
  const pool = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes('AS "repositorySource"'))
        return {
          rows: [
            {
              repositorySource: true,
              preparationPending: Boolean(options.interrupt),
              repositoryBranchCreated: true,
            },
          ],
          rowCount: 1,
        };
      if (sql.includes("SET status = 'archiving'")) {
        agent.status = "archiving";
        agent.archiveCleanupMode = values[1] as WorktreeCleanupMode;
        return { rows: [{ id: agent.id }], rowCount: 1 };
      }
      if (sql.includes("SET archive_cleanup_mode = 'keep'"))
        agent.archiveCleanupMode = "keep";
      if (sql.includes("SET deleted_at = NOW()")) {
        deleted = true;
        events.push("deleted");
      }
      return { rows: [], rowCount: 0 };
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
    home,
    steps,
    hosts,
    child,
    session,
    agent,
    checkout,
    clone: displayPath(roots.repositoryRoot!),
    prepared,
    hookLog,
    deps,
    callbacks,
    runtime,
    events,
    deleted: () => deleted,
  };
}

it.each(["clean", "dirty", "committed", "force", "cascade", "retry"])(
  "archives a real Local repository-source session (%s)",
  async (state) => {
    const f = await fixture();
    if (state === "dirty" || state === "force")
      await writeFile(path.join(f.checkout, "draft.txt"), "keep draft\n");
    if (state === "committed") {
      await writeFile(
        path.join(f.checkout, "unpublished.txt"),
        "keep commit\n"
      );
      await git(f.checkout, "add", "unpublished.txt");
      await git(
        f.checkout,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "-qm",
        "unpublished"
      );
    }
    const head = await git(f.checkout, "rev-parse", "HEAD");
    if (state === "retry") {
      f.agent.status = "error";
      f.agent.lastError = "No checkout is bound to this session";
      expect(f.agent.cwd).toBeTruthy();
    }
    if (state === "cascade") {
      expect(await deleteAgentDirect(f.deps, f.agent.id)).toEqual([f.agent.id]);
    } else {
      await beginArchive(
        f.deps,
        f.agent.id,
        state === "force" ? "force" : "auto"
      );
      await executeArchive(f.deps, f.agent.id, f.callbacks);
      expect(f.callbacks.onError).not.toHaveBeenCalled();
      expect(f.callbacks.onComplete).toHaveBeenCalledWith([f.agent.id]);
    }
    expect(f.deleted()).toBe(true);
    expect(await readFile(f.hookLog, "utf8")).toBe(
      state === "cascade" ? "archive\n" : "stop\narchive\n"
    );
    expect(f.runtime.discard).not.toHaveBeenCalled();
    expect(f.events.indexOf("clear-state")).toBeGreaterThan(
      f.events.indexOf("stop")
    );
    const retained = state === "dirty" || state === "committed";
    expect(existsSync(f.checkout)).toBe(retained);
    if (retained) {
      expect(await git(f.clone, "rev-parse", "feature/archive")).toBe(head);
      expect(f.agent.archiveCleanupMode).toBe("keep");
      if (state === "dirty")
        expect(await readFile(path.join(f.checkout, "draft.txt"), "utf8")).toBe(
          "keep draft\n"
        );
    } else {
      expect(await git(f.clone, "branch", "--list", "feature/archive")).toBe(
        ""
      );
    }
  }
);

const interruptedCleanup = async (action: "discard" | "archive") => {
  const f = await fixture({ interrupt: true });
  expect(existsSync(f.checkout)).toBe(true);
  if (action === "discard")
    await f.child.session.call("session.discard", { session: f.session });
  else {
    await beginArchive(f.deps, f.agent.id, "force");
    await executeArchive(f.deps, f.agent.id, f.callbacks);
    expect(f.callbacks.onError).not.toHaveBeenCalled();
    expect(f.callbacks.onComplete).toHaveBeenCalledWith([f.agent.id]);
  }
  expect(existsSync(f.checkout)).toBe(false);
  expect(
    (await git(f.clone, "branch", "--list", "feature/archive")).trim()
  ).toBe(action === "discard" ? "feature/archive" : "");
};
it("cleans a repository worktree interrupted before binding (discard)", () =>
  interruptedCleanup("discard"));
// The integration base keeps preparation metadata available to archive hooks and release.
it("cleans a repository worktree interrupted before binding (archive)", () =>
  interruptedCleanup("archive"));

it("launches a repository-only project through branch picking, preparation, install and archive", async () => {
  const f = await fixture({ install: "done", pickBranches: true });
  await beginArchive(f.deps, f.agent.id, "force");
  await executeArchive(f.deps, f.agent.id, f.callbacks);
  expect(f.callbacks.onError).not.toHaveBeenCalled();
  expect(existsSync(f.checkout)).toBe(false);
});

it("launches, compares, reviews and archives against master without an explicit base", async () => {
  const f = await fixture({ defaultBranch: "master", pickBranches: true });
  f.agent.baseBranch = null;
  const runners = { child: () => f.child.session };
  const selected = runnerDirectory(runners, f.agent).for(controllerPlacement());
  expect(
    await selected.call("git.defaultBranch", { target: { session: f.session } })
  ).toEqual({ branch: "master", currentBranch: "feature/archive" });
  await expect(
    runnerDirectory({}, f.agent)
      .for(controllerPlacement())
      .call("git.defaultBranch", { target: { session: f.session } })
  ).rejects.toMatchObject({ code: "unavailable" });
  await expect(
    selected.call("git.defaultBranch", {
      target: { session: sessionFromWire("agt_other") },
    })
  ).rejects.toMatchObject({ code: "invalid" });
  expect(await git(f.clone, "branch", "--list", "main")).toBe("");
  expect(f.prepared.worktree?.base).toBe("master");
  await writeFile(path.join(f.checkout, "base.txt"), "base\nchanged\n");
  expect(await readAgentStats(f.agent.id, f.agent, runners)).toMatchObject({
    kind: "success",
    stats: { files: 1, added: 1 },
  });
  expect(
    await readAgentView(
      f.agent,
      {
        kind: "diff",
        baseBranch: null,
        includeUncommitted: true,
        ignoreWhitespace: false,
      },
      runners
    )
  ).toMatchObject({ files: [{ path: "base.txt" }] });
  expect(
    await inspectAgentCheckout(
      f.agent,
      { kind: "changes", baseBranch: null },
      runners
    )
  ).toMatchObject({
    kind: "changes",
    baseRef: "origin/master",
    files: ["base.txt"],
  });
  await beginArchive(f.deps, f.agent.id, "force");
  await executeArchive(f.deps, f.agent.id, f.callbacks);
  expect(f.callbacks.onError).not.toHaveBeenCalled();
  expect(f.deleted()).toBe(true);
  expect(existsSync(f.checkout)).toBe(false);
  expect(await git(f.clone, "branch", "--list", "feature/archive")).toBe("");
  expect(await git(f.clone, "rev-parse", "--verify", "origin/master")).toMatch(
    /[a-f0-9]{40}/
  );
});
