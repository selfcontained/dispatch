import { createRunnerDirectory } from "@dispatch/runner-host";
import {
  hostPrivateState,
  hostEnginePorts,
} from "./helpers/runner-host-ports.js";
import { fixtureAssets } from "./fixtures/public-runner-config.js";
import { testCheckoutRunners } from "./helpers/public-checkout-runner.js";
import {
  runnerDirectory,
  controllerPlacement,
} from "./helpers/runner-host-public.js";
import { launchDirectory } from "../src/agents/workspace-launch.js";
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
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import {
  prepareLocalWorkspace,
  resumeLocalWorkspace,
  worktreeRefusal,
} from "../src/agents/workspace-launch.js";
import { runCommand } from "../src/shared/lib/run-command.js";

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
  const home = path.join(hosts, "home");
  await mkdir(home, { recursive: true });
  const configuration = path.join(hosts, "runner.json");
  await writeFile(
    configuration,
    JSON.stringify({
      env: {
        HOME: home,
        PATH: process.env.PATH,
        CODEX_HOME: path.join(home, ".codex"),
        ...env,
      },
    })
  );
  const lifecycle = createRunnerDirectory({
    privateState: hostPrivateState,
    engines: hostEnginePorts,
    lifecycle: {
      pool: { query: async () => ({ rows: [] }) } as never,
      stateRoot: hosts,
      filesRoot: hosts,
      build: fixtureAssets.build,
      log: { info() {}, warn() {} },
      databaseReady: async () => {},
    },
  }).lifecycle!;
  cleanups.push(() => lifecycle.stop());
  await new Promise<void>((resolve) =>
    lifecycle.start({
      command: [
        process.env.BUN_BINARY ?? "bun",
        fileURLToPath(
          new URL("./fixtures/public-runner-entry.ts", import.meta.url)
        ),
        configuration,
        "local-runner",
      ],
      frozen: false,
      onReady: resolve,
    })
  );
  return { session: lifecycle.connection()!, lifecycle };
}

const git = async (cwd: string, ...args: string[]) =>
  (await runCommand("git", ["-C", cwd, ...args])).stdout;

/** A repository on `main` and `develop`, `.env` ignored and present. */
async function repository(root: string) {
  const checkout = path.join(root, "repository");
  await mkdir(checkout);
  await git(checkout, "init", "-b", "main");
  await git(checkout, "config", "user.name", "Runner");
  await git(checkout, "config", "user.email", "runner@example.test");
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

it("drains dependency-install output in the real Local worktree child", async () => {
  const root = await tempRoot();
  const { checkout } = await repository(root);
  await writeFile(path.join(checkout, "pnpm-lock.yaml"), "");
  await git(checkout, "add", "pnpm-lock.yaml");
  await git(checkout, "commit", "-m", "dependency fixture");
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(
    path.join(bin, "pnpm"),
    `#!${process.execPath}
const { once } = require('node:events');
const { writeFileSync } = require('node:fs');
(async () => {
  for (let i = 0; i < 2048; i++) {
    for (const stream of [process.stdout, process.stderr]) {
      if (!stream.write('x'.repeat(8192))) await once(stream, 'drain');
    }
  }
  writeFileSync('install-completed', 'yes');
})();
`,
    { mode: 0o700 }
  );
  const { session } = await startChild(path.join(root, "hosts"), {
    PATH: bin + path.delimiter + process.env.PATH,
  });
  const steps = progress();
  const workspace = await prepareLocalWorkspace(
    session,
    "noisy-install",
    await resolveLaunchDirectory(checkout),
    {
      name: "Noisy install",
      branch: "noisy-install",
      createNewBranch: true,
    },
    steps
  );
  expect(
    await readFile(
      path.join(workspace.effectiveCwd, "install-completed"),
      "utf8"
    )
  ).toBe("yes");
  expect(steps.mock.calls.map(([step]) => step)).toContainEqual({
    phase: "deps",
    status: "done",
    detail: "pnpm install completed",
  });
});

it("prepares native folders, direct checkouts and independent worktrees in the child", async () => {
  const root = await tempRoot();
  const { checkout, develop } = await repository(root);
  const folder = path.join(root, "folder");
  await mkdir(folder);
  const hosts = path.join(root, "hosts");
  const { session } = await startChild(hosts);
  const native = await resolveLaunchDirectory(checkout);

  expect(
    await prepareLocalWorkspace(
      session,
      "folder",
      await resolveLaunchDirectory(folder),
      null,
      progress()
    )
  ).toMatchObject({
    effectiveCwd: folder,
    worktreePath: null,
    git: { status: "ok", value: null },
  });
  const direct = progress();
  expect(
    await prepareLocalWorkspace(session, "direct", native, null, direct)
  ).toMatchObject({
    effectiveCwd: checkout,
    worktreePath: null,
    git: { value: { branch: "main", repoRoot: checkout } },
  });
  expect(direct.mock.calls).toEqual([[{ phase: "session" }]]);
  // A user's folder and the primary checkout are external: never removed.
  for (const [id, at] of [
    ["folder", folder],
    ["direct", checkout],
  ])
    expect(await stored(hosts, id)).toMatchObject({
      path: at,
      checkout: { path: at, ownership: "external", branch: null },
      source: "prepare",
    });

  // Main's answer for a branch already checked out: Git's own message, not
  // a mapped refusal.
  const busy = await prepareLocalWorkspace(
    session,
    "busy",
    native,
    { name: "Busy", branch: "main", createNewBranch: false },
    progress()
  ).catch((error: unknown) => error);
  expect(busy).toBeInstanceOf(RunnerCallError);
  expect((busy as Error).message).toMatch(
    /Command failed \(git .* worktree add .*already/s
  );
  expect(worktreeRefusal(busy)).toBeNull();

  const request = {
    name: "Work",
    branch: "session/work",
    baseBranch: "develop",
    createNewBranch: true,
  };
  const steps = progress();
  const work = await prepareLocalWorkspace(
    session,
    "work",
    native,
    request,
    steps
  );
  expect(work).toMatchObject({
    baseBranch: "develop",
    worktreeBranch: "session/work",
    worktreePath: path.join(root, "repository-session-work"),
  });
  // Main's phases, in main's order, with the dependency step's result.
  expect(steps.mock.calls.map(([step]) => step)).toEqual([
    { phase: "worktree" },
    { phase: "env" },
    { phase: "deps" },
    {
      phase: "deps",
      status: "done",
      detail:
        "No supported lockfile found; automatic dependency installation skipped.",
    },
    { phase: "session" },
  ]);
  expect(await git(work.effectiveCwd, "rev-parse", "HEAD")).toBe(develop);
  expect(await readFile(path.join(work.effectiveCwd, ".env"), "utf8")).toBe(
    "LOCAL_CONFIG=fixture\n"
  );
  expect(await stored(hosts, "work")).toMatchObject({
    path: work.effectiveCwd,
    checkout: {
      path: work.effectiveCwd,
      ownership: "owned",
      branch: "session/work",
      base: "develop",
    },
    source: "prepare",
  });

  // The same worktree for another launch: main's 409, and the path that was
  // already there is never claimed for that launch.
  const other = await prepareLocalWorkspace(
    session,
    "other",
    native,
    request,
    progress()
  ).catch((error: unknown) => error);
  expect(worktreeRefusal(other)).toMatchObject({ status: 409 });
  expect(
    JSON.parse(
      await readFile(path.join(hosts, "other", "workspace-preparation"), "utf8")
    )
  ).not.toHaveProperty("pending");
  expect(await worktrees(checkout)).toBe(2);

  // The failed request finishes once its branch is free again.
  await git(checkout, "switch", "develop");
  expect(await resumeLocalWorkspace(session, "busy", progress())).toMatchObject(
    { baseBranch: "main", worktreeBranch: "main" }
  );
  expect(await git(checkout, "branch", "--show-current")).toBe("develop");
  // Nothing to resume for a launch that never asked for a worktree.
  expect(await resumeLocalWorkspace(session, "direct", progress())).toBeNull();
});

it("refuses preparation while the child is frozen, and writes nothing", async () => {
  const root = await tempRoot();
  const { checkout } = await repository(root);
  const hosts = path.join(root, "hosts");
  const { session, lifecycle } = await startChild(hosts);
  await lifecycle.writers.freeze();
  const refused = await prepareLocalWorkspace(
    session,
    "frozen",
    await resolveLaunchDirectory(checkout),
    { name: "Frozen", branch: "frozen", createNewBranch: true },
    progress()
  ).catch((error: unknown) => error);
  expect(refused).toMatchObject({ code: "fenced" });
  await expect(
    readFile(path.join(hosts, "frozen", "workspace-preparation"))
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await worktrees(checkout)).toBe(1);
  await lifecycle.writers.thaw();
});

function resolveLaunchDirectory(raw: string) {
  return runnerDirectory(testCheckoutRunners())
    .for(controllerPlacement())
    .call("path.resolve", { path: raw })
    .then(launchDirectory);
}
