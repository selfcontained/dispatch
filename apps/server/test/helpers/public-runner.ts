import { readSessionBindingRows } from "../../src/agents/session-bindings.js";
import { defaultRunnerId } from "../../src/runners/host.js";
import { setTimeout, clearTimeout } from "node:timers";
import "../setup-runner-identity.js";
import { preparePublicRunnerEnvironment } from "../fixtures/public-runner-environment.js";
import { execFileSync } from "node:child_process";
/** Real runner for app integration tests, through public host composition only. */
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRunnerDirectory,
  type CheckoutSession,
  type RunnerHostPorts,
} from "@dispatch/runner-host";
import { hostPrivateState, hostEnginePorts } from "./runner-host-ports.js";
import {
  fixtureAssets,
  type PublicRunnerConfiguration,
} from "../fixtures/public-runner-config.js";
export async function startPublicRunner(
  options: PublicRunnerConfiguration & {
    launchEnvironment?: string;
    stateRoot?: string;
    pool?: import("pg").Pool;
    agents?: Array<Partial<CheckoutSession>>;
  }
) {
  if (!options.env.HOME)
    throw new Error("Public runner fixture requires an isolated HOME");
  // Keep the Unix socket name below macOS's path limit.
  const root = await mkdtemp("/tmp/app-public-runner-");
  const configuration = join(root, "fixture.json");
  const launchEnv = await preparePublicRunnerEnvironment({
    ...options.env,
    ...(options.launchEnvironment && {
      RUNNER_LOCAL_LAUNCH: options.launchEnvironment,
    }),
  });
  await writeFile(
    configuration,
    JSON.stringify({
      env: {
        ...launchEnv,
        CODEX_HOME: options.env.CODEX_HOME ?? join(options.env.HOME, ".codex"),
      },
      providerOrigin: options.providerOrigin,
      cwd: options.cwd,
      build: options.build,
    }),
    { mode: 0o600 }
  );
  const host = createRunnerDirectory({
    privateState: hostPrivateState,
    engines: hostEnginePorts,
    lifecycle: {
      readLocalBindings: async () =>
        options.pool
          ? readSessionBindingRows(options.pool, defaultRunnerId())
          : (options.agents ?? []).map((row) => ({
              id: row.id!,
              cwd: row.cwd ?? null,
              worktreePath: row.worktreePath ?? null,
              worktreeBranch: row.worktreeBranch ?? null,
              baseBranch: null,
              workspacePath: row.workspacePath ?? null,
              launchCwd: row.launchCwd ?? null,
              repositoryRoot: row.gitContext?.repoRoot ?? null,
            })),
      stateRoot: options.stateRoot ?? root,
      filesRoot: options.stateRoot ?? root,
      build: options.build ?? fixtureAssets.build,
      launchEnvironment: launchEnv.RUNNER_LOCAL_LAUNCH,
      log: { info() {}, warn() {} },
      databaseReady: async () => {},
    },
  });
  const lifecycle = host.lifecycle!;
  const stop = async () => {
    await lifecycle.stop();
    await rm(root, { recursive: true, force: true });
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("Public runner fixture did not become ready")),
        15_000
      );
      lifecycle.start({
        command: [
          "/usr/bin/env",
          "-i",
          ...Object.entries(launchEnv).map(([key, value]) => `${key}=${value}`),
          process.env.BUN_BINARY ??
            execFileSync("/usr/bin/which", ["bun"], {
              encoding: "utf8",
            }).trim(),
          fileURLToPath(
            new URL("../fixtures/public-runner-entry.ts", import.meta.url)
          ),
          configuration,
          "local-runner",
        ],
        frozen: false,
        onReady: resolve,
      });
      if (!lifecycle.connection())
        reject(
          new Error("Public runner fixture requires a built-in registration")
        );
    });
    const runners = host.runnerDirectory({
      child: () => lifecycle.connection(),
    });
    return {
      runners,
      lifecycle,
      engines: runners.engines(host.defaultRunnerId()),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
