import {
  applied,
  sessionFromWire,
  displayPath,
} from "@dispatch/runner-protocol/contract";
import {
  createRepositorySource,
  publishRepository,
} from "./real-repository-slice-f.js";
import { createRunnerDirectory } from "@dispatch/runner-host";
const { resolveSavedTarget, savedLaunchTarget } = createRunnerDirectory({
  privateState: {} as never,
  engines: {} as never,
});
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
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { startTestLocalRunner } from "./local-runner-child.js";
import { workspaceWorkload } from "./checkout-workload.js";
import { runCommand } from "../../../runner/src/workload/shared/lib/run-command.js";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const git = async (cwd: string, ...args: string[]) =>
  (await runCommand("git", ["-C", cwd, ...args])).stdout;

export async function nativeArchiveFixture(
  options: {
    install?: "done" | "failed" | "timeout";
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
      options.install === "timeout"
        ? "printf 'local install\\n' > .dependency-step\nprintf '%s' \"$$\" > .dependency-pid\nwhile :; do :; done\n"
        : `printf 'local install\\n' > .dependency-step\nexit ${options.install === "failed" ? 7 : 0}\n`
    );
    await writeFile(
      path.join(source, ".gitignore"),
      ".dependency-step\n.dependency-pid\nnode_modules/\n"
    );
  }
  const { repository, config } = await publishRepository(root, source, remote);
  const home = path.join(root, "home"),
    tools = path.join(root, "only-on-path");
  await mkdir(home);
  await mkdir(tools);
  await writeFile(
    path.join(tools, "npm"),
    '#!/bin/sh\n[ "$*" = install ] || exit 64\nprintf "install\\n" >> "$HOME/npm-invocations"\nexec /bin/sh fixture-install.sh\n',
    { mode: 0o755 }
  );
  const crash = path.join(root, "crash-after-create");
  if (options.interrupt) await writeFile(crash, "");
  let faultEntered!: () => void;
  const fault = new Promise<void>((resolve) => {
    faultEntered = resolve;
  });
  const runnerOptions = {
    workspace: {
      async create(...args: Parameters<typeof workspaceWorkload.create>) {
        const result = await workspaceWorkload.create(...args);
        if (options.interrupt && existsSync(crash)) {
          await rm(crash);
          faultEntered();
          await new Promise<never>(() => {});
        }
        return result;
      },
      async installDependencies(
        directory: string,
        report: Parameters<typeof workspaceWorkload.installDependencies>[1]
      ) {
        await writeFile(path.join(home, "npm-invocations"), "install\n", {
          flag: "a",
        });
        await writeFile(
          path.join(directory, ".dependency-step"),
          "local install\n"
        );
        await report(
          options.install === "done"
            ? { status: "done", detail: "Fixture install completed" }
            : {
                status: "failed",
                detail:
                  options.install === "timeout"
                    ? "Command timed out (npm install), timeoutMs=1000"
                    : "Command failed (npm install), exitCode=7",
              }
        );
      },
    },
    backoffMs: 250,
    ...(options.install === "timeout" && {
      entry: fileURLToPath(
        new URL("../fixtures/repository-timeout-slice-f.ts", import.meta.url)
      ),
    }),
    env: {
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: home,
      GH_CONFIG_DIR: path.join(home, "gh"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      PATH: `${tools}:${process.env.PATH}`,
      NPM_CONFIG_AUDIT: "false",
      NPM_CONFIG_FUND: "false",
      ...(options.interrupt && { RUNNER_DIE_AFTER_CREATE: crash }),
    },
  };
  let child = startTestLocalRunner(hosts, runnerOptions);
  cleanups.push(() => child.stop());
  await child.ready();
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
  let checkout: string;
  if (options.interrupt) {
    const ignored = preparation.catch(() => null);
    await fault;
    controller.abort();
    await ignored;
    await child.stop();
    child = startTestLocalRunner(hosts, runnerOptions);
    await child.ready();
    const receipt = JSON.parse(
      await readFile(
        path.join(hosts, String(session), "workspace-preparation"),
        "utf8"
      )
    );
    checkout = receipt.pending.path;
  } else checkout = displayPath((await preparation).path);
  const receipt = JSON.parse(
    await readFile(
      path.join(hosts, String(session), "workspace-preparation"),
      "utf8"
    )
  );
  return {
    root,
    hosts,
    home,
    steps,
    hookLog,
    child,
    session,
    checkout,
    clone: receipt.source as string,
    branch: "feature/archive",
  };
}
