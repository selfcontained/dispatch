import path from "node:path";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { vi } from "vitest";
import { childProcessEnv } from "../../../runner/src/workload/shared/process/child-environment.js";
import * as fsPromises from "node:fs/promises";
const writeBarrier = vi.hoisted(() => ({
  hook: undefined as undefined | ((file: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      await writeBarrier.hook?.(String(args[0]));
      return actual.writeFile(...args);
    },
  };
});
import { runAgentHost } from "../../../runner/src/host/main.js";
import { installJsFixtureProcesses } from "../../../runner/test/helpers/js-fixture-process.js";
import { withToolSearchPath } from "../../../runner/src/workload/shared/lib/tool-environment.js";
import { withEngineBinDir } from "../../../runner/src/host/engine-bin-dir.js";
import { isPackageBinDir } from "../../../runner/src/host/package-bin-dir.js";

/** The real host state machine with its fake ACP executable evaluated over memory stdio. */
export function createInProcessHost(
  dir: string,
  beforeSessionWrite?: () => Promise<void>,
  processes: Parameters<typeof installJsFixtureProcesses>[0] = {}
) {
  const disposeProcesses = installJsFixtureProcesses(processes);
  const previous = new Set(process.listeners("SIGTERM"));
  const previousInt = new Set(process.listeners("SIGINT"));
  const host = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill(_signal?: string) {
      for (const listener of process.listeners("SIGTERM"))
        if (!previous.has(listener)) listener("SIGTERM");
      return true;
    },
  });
  const exit = vi.spyOn(process, "exit").mockImplementation(((
    code?: number
  ) => {
    host.exitCode = code ?? 0;
    for (const listener of process.listeners("SIGTERM"))
      if (!previous.has(listener)) process.removeListener("SIGTERM", listener);
    for (const listener of process.listeners("SIGINT"))
      if (!previousInt.has(listener))
        process.removeListener("SIGINT", listener);
    disposeProcesses();
    exit.mockRestore();
    queueMicrotask(() => host.emit("exit", host.exitCode, null));
  }) as typeof process.exit);
  if (beforeSessionWrite)
    writeBarrier.hook = async (file) => {
      if (file === join(dir, "session.json")) await beforeSessionWrite();
    };
  const inheritedEnv = process.env;
  process.env = Object.fromEntries(
    [
      "PATH",
      "HOME",
      "TMPDIR",
      "SHELL",
      "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
    ].flatMap((key) =>
      inheritedEnv[key] === undefined ? [] : [[key, inheritedEnv[key]!]]
    )
  );
  const ready = runAgentHost(["--state", dir], {
    build: { version: "1.0.0-fixture", revision: "a".repeat(40) },
    engineVersion: async () => "1.0.0",
    ownership: {
      ownedEnvironment: (env) => ({ env, marker: "fixture-owned" }),
      killOwnedProcesses() {},
    },
    searchPath: { withToolSearchPath, withEngineBinDir, isPackageBinDir },
  }).finally(() => {
    process.env = inheritedEnv;
    writeBarrier.hook = undefined;
  });
  return Object.assign(host, { ready });
}

export async function startInProcessHost(
  dir: string,
  processes: Parameters<typeof installJsFixtureProcesses>[0] = {}
) {
  const host = createInProcessHost(dir, undefined, processes);
  await host.ready;
  return host;
}
