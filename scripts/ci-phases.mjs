import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  killOwnedProcesses,
  ownedEnvironment,
  ownedProcessPids,
} from "../packages/runner-utils/src/shared/process/owned-processes.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
// Allow e2e-isolated.sh / server-tests-isolated.sh to run forward_and_wait
// (~5s) plus docker compose down -v before escalating to SIGKILL.
const DEFAULT_GRACE_MS = 15000;

export function resolveE2eWorkers(cpus = availableParallelism()) {
  return Math.max(1, Math.min(2, Math.floor(cpus / 4)));
}

export const phases = [
  [
    "playwright-policy",
    [
      "node",
      "--test",
      "scripts/playwright-policy.test.mjs",
      "scripts/ci-phases.test.mjs",
      "scripts/check-parallel.test.mjs",
    ],
  ],
  ...["format", "check", "lint:web", "build", "test"].map((name) => [
    name,
    ["pnpm", "run", name],
  ]),
  ["test:e2e", ["pnpm", "run", "test:e2e", `--workers=${resolveE2eWorkers()}`]],
];

// Wave 1 overlaps fast static checks with build (~55-60s fail-fast barrier).
//   - prepare:runtime-assets runs once up front so check's tsc jobs never race
//     with build's apps/web/dist output.
//   - check defers @dispatch/site (astro check) behind a build-done marker so
//     astro check and astro build never touch apps/site/.astro concurrently.
// Wave 2 runs the 3-lane unit/integration test suite alone with gentle worker caps.
// Wave 3 runs test:e2e alone with bounded Playwright workers so headless Chromium
// leaves CPU headroom on shared self-hosted runners.
const WAVE1 = ["playwright-policy", "format", "check", "lint:web", "build"];

export const PHASE_DEPENDENCIES = {
  "playwright-policy": [],
  format: [],
  check: [],
  "lint:web": [],
  build: [],
  test: [...WAVE1],
  "test:e2e": [...WAVE1, "test"],
};

export function budgetReport(rows, startedAt, now) {
  const lines = rows.flatMap(({ name, start, end, lanes }) => {
    const entry = [`${name}: ${((end - start) / 1000).toFixed(1)}s`];
    if (Array.isArray(lanes)) {
      for (const lane of lanes)
        entry.push(
          `  ${lane.name}: ${((lane.end - lane.start) / 1000).toFixed(1)}s`
        );
    }
    return entry;
  });
  if (rows.length) {
    const firstStart = Math.min(...rows.map((row) => row.start));
    const lastEnd = Math.max(...rows.map((row) => row.end));
    lines.unshift(`setup: ${((firstStart - startedAt) / 1000).toFixed(1)}s`);
    lines.push(
      `CI phases wall: ${((lastEnd - firstStart) / 1000).toFixed(1)}s`
    );
    lines.push(
      `after CI phases (artifact smoke/upload/cleanup): ${((now - lastEnd) / 1000).toFixed(1)}s`
    );
  }
  const elapsed = (now - startedAt) / 1000;
  lines.push(
    `Total observed: ${elapsed.toFixed(1)}s / 300s target (${elapsed > 300 ? "over" : "within"} budget; report only)`
  );
  return lines.join("\n");
}

function readLaneTimings(laneTimingFile) {
  if (!laneTimingFile) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(laneTimingFile, "utf8"));
    return Array.isArray(parsed?.lanes) ? parsed.lanes : undefined;
  } catch {
    return undefined;
  } finally {
    rmSync(laneTimingFile, { force: true });
  }
}

function flushChunks(chunks, stdout, stderr) {
  for (const { stream, data } of chunks) {
    (stream === "stderr" ? stderr : stdout).write(data);
  }
}

function onceStreamEnd(stream) {
  if (!stream || stream.readableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once("end", resolve);
    stream.once("close", resolve);
  });
}

function signalChildTree(child, signal) {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to signaling the direct child if the group is already gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Child may already have exited.
  }
}

function resolveGraceMs(graceMs, env) {
  if (typeof graceMs === "number" && Number.isFinite(graceMs) && graceMs >= 0) {
    return graceMs;
  }
  const raw = env.DISPATCH_CI_GRACE_MS;
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_GRACE_MS;
}

async function waitForOwnedDrain(marker, activeChildren, graceMs) {
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    let remaining = activeChildren.size;
    if (remaining === 0) {
      try {
        remaining = ownedProcessPids(marker).length;
      } catch {
        return;
      }
    }
    if (remaining === 0) return;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(40, Math.max(1, deadline - Date.now())))
    );
  }
}

function runPhaseCommand(
  name,
  [command, ...args],
  { env, extraEnv, buffered, activeChildren, isAborted, stdout, stderr }
) {
  return new Promise((resolve) => {
    const start = Date.now();
    const phaseEnv = { ...env, ...(extraEnv ?? {}) };
    const laneTimingFile =
      name === "test"
        ? path.join(
            tmpdir(),
            `dispatch-test-lanes-${process.pid}-${start}.json`
          )
        : undefined;
    if (laneTimingFile) phaseEnv.DISPATCH_TEST_LANES_TIMINGS = laneTimingFile;

    const inheritStdio =
      !buffered && stdout === process.stdout && stderr === process.stderr;
    const chunks = [];
    const child = spawn(command, args, {
      env: phaseEnv,
      detached: process.platform !== "win32",
      stdio: inheritStdio ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);
    if (!inheritStdio) {
      child.stdout?.on("data", (data) => {
        if (buffered) chunks.push({ stream: "stdout", data });
        else stdout.write(data);
      });
      child.stderr?.on("data", (data) => {
        if (buffered) chunks.push({ stream: "stderr", data });
        else stderr.write(data);
      });
    }
    const streamsEnd = inheritStdio
      ? Promise.resolve()
      : Promise.all([onceStreamEnd(child.stdout), onceStreamEnd(child.stderr)]);

    let settled = false;
    const finish = async (status) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      if (!inheritStdio && !isAborted()) {
        await Promise.race([
          streamsEnd,
          new Promise((r) => setTimeout(r, 500)),
        ]);
      }
      const end = Date.now();
      const lanes = readLaneTimings(laneTimingFile);
      resolve({ name, start, end, status, lanes, chunks });
    };

    child.on("error", (error) => {
      const message = `${error.message}\n`;
      if (buffered)
        chunks.push({ stream: "stderr", data: Buffer.from(message) });
      else stderr.write(message);
      void finish(1);
    });
    child.on("exit", (code, signal) => {
      void finish(code ?? (signal ? 1 : 0));
    });
  });
}

function printPhaseTiming(result, stdout) {
  stdout.write(
    `CI phase ${result.name}: ${((result.end - result.start) / 1000).toFixed(1)}s${result.status === 0 ? "" : ` (exit ${result.status})`}\n`
  );
  if (result.lanes) {
    for (const lane of result.lanes) {
      stdout.write(
        `  CI phase ${result.name} ${lane.name}: ${((lane.end - lane.start) / 1000).toFixed(1)}s\n`
      );
    }
  }
}

function recordTiming(timingFile, result) {
  if (!timingFile) return;
  appendFileSync(
    timingFile,
    JSON.stringify({
      name: result.name,
      start: result.start,
      end: result.end,
      ...(result.lanes ? { lanes: result.lanes } : {}),
    }) + "\n"
  );
}

export async function runPhases(options = {}) {
  const env = options.env ?? process.env;
  const phaseList = options.phases ?? phases;
  const dependencies = options.dependencies ?? PHASE_DEPENDENCIES;
  const sequential = options.sequential ?? env.DISPATCH_CI_SEQUENTIAL === "1";
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const timingFile = options.timingFile ?? env.DISPATCH_CI_TIMINGS;
  const graceMs = resolveGraceMs(options.graceMs, env);
  const owned = ownedEnvironment(env);
  const activeChildren = new Set();

  const phaseNames = new Set(phaseList.map(([name]) => name));
  const overlapCheckAndBuild =
    !sequential &&
    phaseNames.has("check") &&
    phaseNames.has("build") &&
    !(dependencies.check ?? []).includes("build") &&
    !(dependencies.build ?? []).includes("check");
  const prepareRuntimeAssets =
    options.prepareRuntimeAssets ?? overlapCheckAndBuild;
  const buildDoneMarker = overlapCheckAndBuild
    ? path.join(tmpdir(), `dispatch-ci-build-done-${process.pid}-${Date.now()}`)
    : null;
  const signalBuildDone = (state) => {
    if (!buildDoneMarker) return;
    try {
      writeFileSync(buildDoneMarker, `${state}\n`, "utf8");
    } catch {
      // Best-effort wake for deferred @dispatch/site check.
    }
  };

  let signalExitCode = null;
  let drainPromise = null;
  const signalHandlers = [];

  const handleSignal = (signal) => {
    if (signalExitCode !== null) return;
    signalExitCode = signal === "SIGINT" ? 130 : 143;
    signalBuildDone("failed");
    for (const child of activeChildren) {
      // Signal the detached process group so pnpm -> sh -c -> script all receive
      // SIGTERM (e.g. e2e-isolated.sh Docker teardown and test-lanes.mjs).
      signalChildTree(child, "SIGTERM");
    }
    drainPromise = waitForOwnedDrain(owned.marker, activeChildren, graceMs);
  };

  for (const signal of SIGNALS) {
    const listener = () => handleSignal(signal);
    signalHandlers.push([signal, listener]);
    process.on(signal, listener);
  }

  const wallStart = Date.now();
  const completedByName = new Map();
  const flushedNames = new Set();
  let cleanupError = false;

  const flushBatch = (names) => {
    for (const name of names) {
      if (flushedNames.has(name)) continue;
      const result = completedByName.get(name);
      if (!result) continue;
      flushedNames.add(name);
      stdout.write(
        `\n==================== CI phase ${name} ====================\n`
      );
      flushChunks(result.chunks, stdout, stderr);
    }
  };

  try {
    if (prepareRuntimeAssets) {
      const prep = spawnSync(
        "bun",
        ["scripts/generate-server-runtime-assets.mjs"],
        { env: owned.env, stdio: ["ignore", "pipe", "pipe"] }
      );
      if (prep.status !== 0) {
        if (prep.stdout?.length) stdout.write(prep.stdout);
        if (prep.stderr?.length) stderr.write(prep.stderr);
        if (prep.error) stderr.write(`${prep.error.message}\n`);
        return {
          status: prep.status ?? 1,
          results: [],
          wallMs: Date.now() - wallStart,
        };
      }
    }

    if (sequential) {
      for (const [name, cmd] of phaseList) {
        if (signalExitCode !== null) break;
        const result = await runPhaseCommand(name, cmd, {
          env: owned.env,
          buffered: false,
          activeChildren,
          isAborted: () => signalExitCode !== null,
          stdout,
          stderr,
        });
        completedByName.set(name, result);
        printPhaseTiming(result, stdout);
        recordTiming(timingFile, result);
        if (result.status !== 0) break;
      }
    } else {
      const pending = new Map(phaseList);
      const running = new Map();

      const startReady = () => {
        if (signalExitCode !== null) return;
        const ready = [];
        for (const [name, cmd] of pending) {
          const deps = dependencies[name] ?? [];
          if (
            deps.some(
              (dep) =>
                completedByName.has(dep) &&
                completedByName.get(dep).status !== 0
            )
          ) {
            pending.delete(name);
            continue;
          }
          if (!deps.every((dep) => completedByName.has(dep))) continue;
          ready.push([name, cmd]);
        }
        if (ready.length === 0) return;

        // Stream solo phases (e.g. test, test:e2e) live so cancellation or
        // CI timeouts never discard logs; buffer only concurrent waves.
        const solo = running.size === 0 && ready.length === 1;
        if (!solo) {
          stdout.write(
            `\n==> Starting parallel CI phases: ${ready.map(([name]) => name).join(", ")}\n`
          );
        }
        for (const [name, cmd] of ready) {
          pending.delete(name);
          if (solo) {
            flushedNames.add(name);
            stdout.write(
              `\n==================== CI phase ${name} ====================\n`
            );
          }
          const extraEnv =
            overlapCheckAndBuild && name === "check"
              ? {
                  DISPATCH_CHECK_SKIP_PREPARE: "1",
                  DISPATCH_CHECK_DEFER_SITE_UNTIL: buildDoneMarker,
                }
              : undefined;
          const p = runPhaseCommand(name, cmd, {
            env: owned.env,
            extraEnv,
            buffered: !solo,
            activeChildren,
            isAborted: () => signalExitCode !== null,
            stdout,
            stderr,
          }).then((result) => {
            if (name === "build") {
              signalBuildDone(result.status === 0 ? "done" : "failed");
            }
            running.delete(name);
            completedByName.set(name, result);
            recordTiming(timingFile, result);
            return result;
          });
          running.set(name, p);
        }
      };

      startReady();
      while (running.size > 0) {
        await Promise.race(running.values());
        if (running.size === 0) {
          flushBatch(phaseList.map(([name]) => name));
        }
        startReady();
      }

      // Flush any remaining buffered phases in canonical phase order.
      flushBatch(phaseList.map(([name]) => name));
    }
    if (drainPromise) await drainPromise;
  } finally {
    signalBuildDone("failed");
    if (buildDoneMarker) rmSync(buildDoneMarker, { force: true });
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

  const orderedResults = phaseList
    .map(([name]) => completedByName.get(name))
    .filter(Boolean);
  const wallMs = Date.now() - wallStart;

  if (!sequential && orderedResults.length > 0) {
    stdout.write(
      "\n==================== CI phase summary ====================\n"
    );
    for (const result of orderedResults) {
      printPhaseTiming(result, stdout);
    }
    stdout.write(`CI phases wall: ${(wallMs / 1000).toFixed(1)}s\n`);
  }

  if (cleanupError) return { status: 1, results: orderedResults, wallMs };
  if (signalExitCode !== null)
    return { status: signalExitCode, results: orderedResults, wallMs };
  const failed = orderedResults.find((result) => result.status !== 0);
  return {
    status: failed ? failed.status : 0,
    results: orderedResults,
    wallMs,
  };
}

async function main() {
  const timingFile = process.env.DISPATCH_CI_TIMINGS;
  if (process.argv.includes("--report")) {
    let rows = [];
    try {
      rows = readFileSync(timingFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse);
    } catch {
      console.log(
        "No completed CI phases recorded (setup failure or docs path)."
      );
    }
    const startedAt = Number(process.env.DISPATCH_CI_STARTED_AT) * 1000;
    if (Number.isFinite(startedAt))
      console.log(budgetReport(rows, startedAt, Date.now()));
    else console.log("CI start clock unavailable; elapsed time unknown.");
    return;
  }
  const { status } = await runPhases();
  process.exitCode = status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
