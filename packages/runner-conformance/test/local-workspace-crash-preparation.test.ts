/*
 * Local launch preparation through the real local runner child (T18): the
 * app's request goes to `workspace.prepare` on a child running the app's own
 * `posix-user` platform, over its socket. Temp repositories only; every
 * child is stopped at the end of its test.
 */
import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  RunnerCallError,
  applied,
  pathFromWire,
  type Runner,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import {
  superviseRunner,
  type LaunchedRunner,
} from "../../runner-client/src/launcher/index.js";
import { LocalRunnerSession } from "../../runner-client/src/session/local-runner.js";
import { createCommandRunner } from "@dispatch/runner-utils/shared/lib/run-command";

const runCommand = createCommandRunner(true);
const entry = fileURLToPath(
  new URL("./fixtures/local-runner-entry.ts", import.meta.url)
);
const bun = process.env.BUN_BINARY ?? "bun";
const embeddedBuild = { version: "1.0.0-fixture", revision: "a".repeat(40) };
const build = {
  version: embeddedBuild.version,
  ...(embeddedBuild.revision && { revision: embeddedBuild.revision }),
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanups.splice(0).reverse()) await run();
});

async function tempRoot() {
  const root = await mkdtemp(
    path.join(await realpath(os.tmpdir()), "runner-workspace-")
  );
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** The app's local runner child on `hosts`, supervised as the app does. */
async function startChild(hosts: string, env: Record<string, string> = {}) {
  const session = new LocalRunnerSession({
    description: {
      runnerId: "local" as never,
      displayName: "Local",
      build,
      protocol: 1 as never,
      engines: [],
      capabilities: {},
    },
  });
  const pids: number[] = [];
  let current: LaunchedRunner | null = null;
  let readyNow: () => void = () => {};
  let ready = new Promise<void>((resolve) => (readyNow = resolve));
  const supervisor = superviseRunner({
    command: [bun, entry, "local-runner"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH:
        process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH,
      ...env,
    },
    start: {
      build,
      roots: { state: hosts, files: hosts },
      config: { runnerId: "local", displayName: "Local", engines: [] },
    },
    backoff: { initialMs: 50, maxMs: 200 },
    onState(state) {
      if (state.state === "ready") {
        current = state.runner;
        pids.push(state.runner.pid);
        session.setEndpoint({
          socket: state.runner.ready.socket,
          nonce: state.runner.ready.nonce,
        });
        readyNow();
      } else if (state.state !== "starting") {
        current = null;
        session.setEndpoint(null);
        ready = new Promise<void>((resolve) => (readyNow = resolve));
      }
    },
  });
  cleanups.push(async () => {
    session.close();
    await supervisor.stop(2_000);
  });
  await ready;
  await session.call("runner.describe", {}, { wait: true });
  return {
    session,
    pids,
    child: () => {
      if (!current) throw new Error("No child running");
      return current;
    },
  };
}

const git = async (cwd: string, ...args: string[]) =>
  (await runCommand("git", ["-C", cwd, ...args])).stdout;

/** A repository on `main` and `develop`, `.env` ignored and present. */
async function repository(root: string) {
  const checkout = path.join(root, "repository");
  await mkdir(checkout);
  await git(checkout, "init", "-b", "main");
  await writeFile(path.join(checkout, ".gitignore"), ".env\n");
  await git(checkout, "add", ".gitignore");
  const commit = (message: string) =>
    git(
      checkout,
      "-c",
      "user.name=Runner",
      "-c",
      "user.email=runner@example.test",
      "commit",
      "--allow-empty",
      "-m",
      message
    );
  await commit("main");
  await git(checkout, "switch", "-c", "develop");
  await commit("develop");
  const develop = await git(checkout, "rev-parse", "HEAD");
  await git(checkout, "switch", "main");
  await writeFile(path.join(checkout, ".env"), "LOCAL_CONFIG=fixture\n");
  return { checkout, develop };
}

const worktrees = async (checkout: string) =>
  (
    (await git(checkout, "worktree", "list", "--porcelain")).match(
      /^worktree /gm
    ) ?? []
  ).length;

/** The binding the child stored for a session. */
async function stored(hosts: string, session: string) {
  const name = createHash("sha256").update(session).digest("hex");
  return JSON.parse(
    await readFile(path.join(hosts, ".bindings", `${name}.json`), "utf8")
  );
}

const progress = () => vi.fn().mockResolvedValue(undefined);

it("finishes a launch whose runner died after Git made the worktree, without a second one", async () => {
  const root = await tempRoot();
  const { checkout } = await repository(root);
  const hosts = path.join(root, "hosts");
  const marker = path.join(root, "die-after-create");
  await writeFile(marker, "");
  const { session, pids } = await startChild(hosts, {
    RUNNER_DIE_AFTER_CREATE: marker,
  });
  const native = await resolveLaunchDirectory(checkout);
  const request = {
    name: "Crash",
    branch: "session/crash",
    createNewBranch: true,
    location: "nested" as const,
  };
  // Loss is observable; retry the same recorded request after the child returns.
  await expect(
    prepareLocalWorkspace(session, "crash", native, request, progress())
  ).rejects.toMatchObject({ code: "unknown_outcome" });
  await session.call("runner.describe", {}, { wait: true });
  const prepared = await prepareLocalWorkspace(
    session,
    "crash",
    native,
    request,
    progress()
  );
  expect(pids.length).toBe(2);
  const nested = path.join(checkout, ".dispatch", "worktrees", "session-crash");
  expect(prepared).toMatchObject({
    effectiveCwd: nested,
    worktreePath: nested,
    worktreeBranch: "session/crash",
    baseBranch: "main",
  });
  expect(await worktrees(checkout)).toBe(2);
  expect(await readFile(path.join(nested, ".env"), "utf8")).toBe(
    "LOCAL_CONFIG=fixture\n"
  );
  expect(await stored(hosts, "crash")).toMatchObject({
    checkout: { path: nested, ownership: "owned" },
  });
  // The restarted child persisted the current preparation receipt.
  expect(
    JSON.parse(
      await readFile(path.join(hosts, "crash", "workspace-preparation"), "utf8")
    ).request.branch
  ).toBe("session/crash");
});

it("binds a launch whose runner died after preparing and before binding", async () => {
  const root = await tempRoot();
  const { checkout } = await repository(root);
  const hosts = path.join(root, "hosts");
  const marker = path.join(root, "die-after-install");
  await writeFile(marker, "");
  const { session, pids, child } = await startChild(hosts, {
    RUNNER_DIE_AFTER_INSTALL: marker,
  });
  const native = await resolveLaunchDirectory(checkout);
  const request = { name: "Late", branch: "late", createNewBranch: true };
  // The restarted child's import ran first and holds the row's folder as
  // external (the row still names the source folder): the prepared binding
  // replaces it.
  const launch = prepareLocalWorkspace(
    session,
    "late",
    native,
    request,
    progress()
  ).catch((error: unknown) => error);
  while (pids.length < 2) await new Promise((r) => setTimeout(r, 20));
  await child().importBindings(
    [{ session: "late", path: checkout, currentPath: null, worktree: null }],
    10_000
  );
  expect(await launch).toMatchObject({ code: "unknown_outcome" });
  await session.call("runner.describe", {}, { wait: true });
  const prepared = await prepareLocalWorkspace(
    session,
    "late",
    native,
    request,
    progress()
  );
  expect(await worktrees(checkout)).toBe(2);
  expect(await stored(hosts, "late")).toMatchObject({
    path: prepared.effectiveCwd,
    checkout: { path: prepared.effectiveCwd, ownership: "owned" },
    source: "prepare",
  });
  // A repeat answers from what is recorded: no new worktree, same binding.
  expect(
    await prepareLocalWorkspace(session, "late", native, request, progress())
  ).toMatchObject({ worktreePath: prepared.effectiveCwd });
  expect(await worktrees(checkout)).toBe(2);
});

it("keeps a worktree main created as the import found it", async () => {
  const root = await tempRoot();
  const { checkout } = await repository(root);
  const hosts = path.join(root, "hosts");
  const { session, child } = await startChild(hosts);
  const made = path.join(root, "repository-main-made");
  await git(checkout, "worktree", "add", "-b", "main-made", made, "main");
  await child().importBindings(
    [
      {
        session: "old",
        path: made,
        currentPath: null,
        worktree: { path: made, branch: "main-made", base: "main" },
      },
    ],
    10_000
  );
  // No receipt: nothing to resume, and the imported binding stays.
  expect(await resumeLocalWorkspace(session, "old", progress())).toBeNull();
  expect(await stored(hosts, "old")).toMatchObject({
    checkout: { path: made, ownership: "owned" },
    source: "import",
  });
  const described = await session.call("workspace.describe", {
    session: sessionFromWire("old"),
  });
  expect(described.worktree).toMatchObject({ branch: "main-made" });
});

const resolveLaunchDirectory = async (cwd: string) => ({ cwd });
const copyIgnored = [
  ".env",
  ".env.local",
  ".env.development.local",
  ".env.production.local",
  ".env.test.local",
  ".dev.vars",
  "local.settings.json",
  "terraform.tfvars",
  "terraform.tfvars.json",
];
const project = (binding: any) => ({
  effectiveCwd: binding.path,
  worktreePath: binding.worktree?.path ?? null,
  worktreeBranch: binding.worktree?.branch ?? null,
  baseBranch: binding.worktree?.base ?? null,
});
async function prepareLocalWorkspace(
  runner: Runner,
  id: string,
  directory: { cwd: string },
  worktree: {
    name: string;
    branch: string;
    createNewBranch: boolean;
    location?: string;
  },
  _progress: unknown
) {
  return project(
    applied(
      await runner.call("workspace.prepare", {
        session: sessionFromWire(id),
        source: { directory: pathFromWire(directory.cwd) },
        worktree: {
          name: worktree.name,
          branch: worktree.branch,
          create: worktree.createNewBranch,
          ...(worktree.location === "nested"
            ? { location: { nested: ".dispatch/worktrees" } }
            : {}),
        },
        copyIgnored,
        installDependencies: true,
      })
    )
  );
}
async function resumeLocalWorkspace(
  runner: Runner,
  id: string,
  _progress: unknown
) {
  const binding = applied(
    await runner.call("workspace.resume", { session: sessionFromWire(id) })
  );
  return binding ? project(binding) : null;
}
