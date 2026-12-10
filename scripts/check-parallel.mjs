import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  killOwnedProcesses,
  ownedEnvironment,
} from "../packages/runner-utils/src/shared/process/owned-processes.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

function tscBinary(cwd) {
  const local = path.join(cwd, "node_modules", ".bin", "tsc");
  if (existsSync(local)) return local;
  return path.join(REPO_ROOT, "node_modules", ".bin", "tsc");
}

function tscTarget(name, relCwd, extraArgs = []) {
  const cwd = path.resolve(REPO_ROOT, relCwd);
  return {
    name,
    cwd,
    command: tscBinary(cwd),
    args: ["--noEmit", ...extraArgs],
  };
}

// Ordered roughly longest-first so bounded worker pools minimize tail latency.
// Every workspace and test tsconfig previously chained in `package.json`'s
// `check` script is included here.
export const CHECK_TARGETS = [
  tscTarget("@dispatch/web", "apps/web"),
  tscTarget("@dispatch/server (test-support)", "apps/server", [
    "-p",
    "tsconfig.test-support.json",
  ]),
  tscTarget("@dispatch/server", "apps/server"),
  tscTarget(
    "@dispatch/runner-conformance (test)",
    "packages/runner-conformance",
    ["-p", "tsconfig.test.json"]
  ),
  tscTarget("@dispatch/runner (test)", "packages/runner", [
    "-p",
    "tsconfig.test.json",
  ]),
  tscTarget("@dispatch/runner-host (test)", "packages/runner-host", [
    "-p",
    "tsconfig.test.json",
  ]),
  tscTarget("@dispatch/runner-host", "packages/runner-host"),
  {
    name: "@dispatch/site",
    cwd: REPO_ROOT,
    command: "pnpm",
    args: ["run", "check:site"],
  },
  tscTarget("runner-tunnel", ".", [
    "-p",
    "scripts/test-support/runner-tunnel/tsconfig.json",
  ]),
  tscTarget("@dispatch/runner", "packages/runner", ["-p", "tsconfig.json"]),
  tscTarget("@dispatch/runner-client (test)", "packages/runner-client", [
    "-p",
    "tsconfig.test.json",
  ]),
  tscTarget("@dispatch/runner-conformance", "packages/runner-conformance", [
    "-p",
    "tsconfig.json",
  ]),
  tscTarget("@dispatch/runner-client", "packages/runner-client", [
    "-p",
    "tsconfig.json",
  ]),
  tscTarget("@dispatch/runner-protocol (test)", "packages/runner-protocol", [
    "-p",
    "tsconfig.test.json",
  ]),
  tscTarget("@dispatch/shared", "packages/shared"),
  tscTarget("@dispatch/browser-extension", "apps/browser-extension"),
  tscTarget("@dispatch/runner-protocol", "packages/runner-protocol", [
    "-p",
    "tsconfig.json",
  ]),
  tscTarget(
    "@dispatch/runner-protocol (portable)",
    "packages/runner-protocol",
    ["-p", "tsconfig.portable.json"]
  ),
  tscTarget("@dispatch/runner-utils", "packages/runner-utils"),
];

export const PREPARE_STEP = {
  name: "prepare:runtime-assets",
  cwd: REPO_ROOT,
  command: "bun",
  args: ["scripts/generate-server-runtime-assets.mjs"],
};

export function resolveConcurrency(
  env = process.env,
  cpus = availableParallelism()
) {
  const raw = env.DISPATCH_CHECK_CONCURRENCY;
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  }
  return Math.max(2, Math.min(3, Math.floor(cpus / 5)));
}

function onceStreamEnd(stream) {
  if (!stream || stream.readableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once("end", resolve);
    stream.once("close", resolve);
  });
}

function runBufferedStep(step, { env, activeChildren, isAborted }) {
  return new Promise((resolve) => {
    const start = Date.now();
    const chunks = [];
    const child = spawn(step.command, step.args ?? [], {
      cwd: step.cwd ?? REPO_ROOT,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);
    child.stdout?.on("data", (data) => chunks.push({ stream: "stdout", data }));
    child.stderr?.on("data", (data) => chunks.push({ stream: "stderr", data }));
    const streamsEnd = Promise.all([
      onceStreamEnd(child.stdout),
      onceStreamEnd(child.stderr),
    ]);

    let settled = false;
    const finish = async (status) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      if (!isAborted()) {
        await Promise.race([
          streamsEnd,
          new Promise((r) => setTimeout(r, 500)),
        ]);
      }
      resolve({
        name: step.name,
        start,
        end: Date.now(),
        status,
        chunks,
      });
    };

    child.on("error", (error) => {
      chunks.push({
        stream: "stderr",
        data: Buffer.from(`${error.message}\n`),
      });
      void finish(1);
    });
    child.on("exit", (code, signal) => {
      void finish(code ?? (signal ? 1 : 0));
    });
  });
}

function flushChunks(chunks, stdout, stderr) {
  for (const { stream, data } of chunks) {
    (stream === "stderr" ? stderr : stdout).write(data);
  }
}

async function waitForMarkerFile(markerFile, isAborted) {
  while (!isAborted()) {
    if (existsSync(markerFile)) {
      try {
        return readFileSync(markerFile, "utf8").trim();
      } catch {
        return "done";
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return "aborted";
}

function signalChildTree(child, signal) {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to signaling the direct child.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Child may already have exited.
  }
}

export async function runChecks(options = {}) {
  const env = options.env ?? process.env;
  const targets = options.targets ?? CHECK_TARGETS;
  const skipPrepare = env.DISPATCH_CHECK_SKIP_PREPARE === "1";
  const prepareStep =
    options.prepareStep !== undefined
      ? options.prepareStep
      : skipPrepare
        ? null
        : PREPARE_STEP;
  const deferSiteUntil =
    options.deferSiteUntil ?? env.DISPATCH_CHECK_DEFER_SITE_UNTIL;
  const concurrency = Math.max(
    1,
    Math.min(
      targets.length || 1,
      options.concurrency ?? resolveConcurrency(env)
    )
  );
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const owned = ownedEnvironment(env);
  const activeChildren = new Set();

  let signalExitCode = null;
  const signalHandlers = [];
  const handleSignal = (signal) => {
    if (signalExitCode !== null) return;
    signalExitCode = signal === "SIGINT" ? 130 : 143;
    for (const child of activeChildren) {
      signalChildTree(child, "SIGTERM");
    }
  };
  for (const signal of SIGNALS) {
    const listener = () => handleSignal(signal);
    signalHandlers.push([signal, listener]);
    process.on(signal, listener);
  }

  const wallStart = Date.now();
  const results = new Array(targets.length);
  let cleanupError = false;
  let prepareResult = null;

  try {
    if (prepareStep) {
      prepareResult = await runBufferedStep(prepareStep, {
        env: owned.env,
        activeChildren,
        isAborted: () => signalExitCode !== null,
      });
      if (prepareResult.status !== 0 || signalExitCode !== null) {
        flushChunks(prepareResult.chunks, stdout, stderr);
        const wallMs = Date.now() - wallStart;
        return {
          status: signalExitCode ?? prepareResult.status,
          results: [],
          wallMs,
        };
      }
    }

    const immediateIndices = [];
    const deferredIndices = [];
    for (let i = 0; i < targets.length; i++) {
      if (deferSiteUntil && targets[i].name === "@dispatch/site") {
        deferredIndices.push(i);
      } else {
        immediateIndices.push(i);
      }
    }

    let nextImmediate = 0;
    const worker = async () => {
      while (signalExitCode === null) {
        const pos = nextImmediate++;
        if (pos >= immediateIndices.length) return;
        const index = immediateIndices[pos];
        results[index] = await runBufferedStep(targets[index], {
          env: owned.env,
          activeChildren,
          isAborted: () => signalExitCode !== null,
        });
      }
    };

    const runDeferred = async () => {
      if (deferredIndices.length === 0) return;
      const markerState = await waitForMarkerFile(
        deferSiteUntil,
        () => signalExitCode !== null
      );
      if (signalExitCode !== null || markerState === "failed") return;
      for (const index of deferredIndices) {
        if (signalExitCode !== null) return;
        results[index] = await runBufferedStep(targets[index], {
          env: owned.env,
          activeChildren,
          isAborted: () => signalExitCode !== null,
        });
      }
    };

    await Promise.all([
      ...Array.from({ length: concurrency }, () => worker()),
      runDeferred(),
    ]);
  } finally {
    for (const [signal, listener] of signalHandlers) {
      process.off(signal, listener);
    }
    try {
      killOwnedProcesses(owned.marker);
    } catch {
      stderr.write("Owned process cleanup failed\n");
      cleanupError = true;
    } finally {
      for (const child of activeChildren) {
        if (child.exitCode === null && child.signalCode === null) {
          signalChildTree(child, "SIGKILL");
        }
      }
    }
  }

  const completed = results.filter(Boolean);
  for (const result of completed) {
    const hasOutput = result.chunks.some((chunk) => chunk.data.length > 0);
    if (result.status !== 0 || hasOutput) {
      stdout.write(
        `\n==> [check] ${result.name} (${((result.end - result.start) / 1000).toFixed(1)}s, ${result.status === 0 ? "pass" : `exit ${result.status}`})\n`
      );
      flushChunks(result.chunks, stdout, stderr);
    }
  }

  const wallMs = Date.now() - wallStart;
  const failed = completed.filter((result) => result.status !== 0);
  const slowest = [...completed]
    .sort((a, b) => b.end - b.start - (a.end - a.start))
    .slice(0, 5)
    .map((r) => `${r.name}: ${((r.end - r.start) / 1000).toFixed(1)}s`)
    .join(", ");
  stdout.write(
    `Typecheck (${completed.length}/${targets.length} targets, concurrency ${concurrency}): ${failed.length ? `${failed.length} failed` : "all passed"} in ${(wallMs / 1000).toFixed(1)}s${slowest ? ` (slowest: ${slowest})` : ""}\n`
  );

  if (cleanupError) return { status: 1, results: completed, wallMs };
  if (signalExitCode !== null)
    return { status: signalExitCode, results: completed, wallMs };
  return {
    status: failed.length ? failed[0].status : 0,
    results: completed,
    wallMs,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { status } = await runChecks();
  process.exitCode = status;
}
