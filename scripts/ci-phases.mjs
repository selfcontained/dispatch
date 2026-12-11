import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  killOwnedProcesses,
  ownedEnvironment,
} from "../packages/runner-utils/src/shared/process/owned-processes.js";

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
    ],
  ],
  ...["format", "check", "lint:web", "build", "test"].map((name) => [
    name,
    ["pnpm", "run", name],
  ]),
  ["test:e2e", ["pnpm", "run", "test:e2e", `--workers=${resolveE2eWorkers()}`]],
];

// Each wave runs its phases in parallel; solo waves stream live. Separating
// build, test, and test:e2e avoids asset/Astro races and keeps host load gentle.
export const waves = [
  ["playwright-policy", "format", "lint:web", "check"],
  ["build"],
  ["test"],
  ["test:e2e"],
];

export function budgetReport(rows, startedAt, now) {
  const lines = rows.flatMap(({ name, start, end, lanes }) => [
    `${name}: ${((end - start) / 1000).toFixed(1)}s`,
    ...(Array.isArray(lanes)
      ? lanes.map(
          (lane) =>
            `  ${lane.name}: ${((lane.end - lane.start) / 1000).toFixed(1)}s`
        )
      : []),
  ]);
  if (rows.length) {
    const firstStart = Math.min(...rows.map((r) => r.start));
    const lastEnd = Math.max(...rows.map((r) => r.end));
    lines.unshift(`setup: ${((firstStart - startedAt) / 1000).toFixed(1)}s`);
    lines.push(
      `CI phases wall: ${((lastEnd - firstStart) / 1000).toFixed(1)}s`,
      `after CI phases (artifact smoke/upload/cleanup): ${((now - lastEnd) / 1000).toFixed(1)}s`
    );
  }
  const elapsed = (now - startedAt) / 1000;
  lines.push(
    `Total observed: ${elapsed.toFixed(1)}s / 300s target (${elapsed > 300 ? "over" : "within"} budget; report only)`
  );
  return lines.join("\n");
}

function readLaneTimings(file) {
  if (!file) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(parsed?.lanes) ? parsed.lanes : undefined;
  } catch {
    return undefined;
  } finally {
    rmSync(file, { force: true });
  }
}

function signalChild(child, signal) {
  try {
    if (process.platform !== "win32" && child.pid)
      process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

function runPhase(
  name,
  [command, ...args],
  { env, buffered, active, stdout, stderr }
) {
  return new Promise((resolve) => {
    const start = Date.now();
    const laneFile =
      name === "test"
        ? path.join(
            tmpdir(),
            `dispatch-test-lanes-${process.pid}-${start}.json`
          )
        : undefined;
    const phaseEnv = laneFile
      ? { ...env, DISPATCH_TEST_LANES_TIMINGS: laneFile }
      : env;
    const inherit =
      !buffered && stdout === process.stdout && stderr === process.stderr;
    const chunks = [];
    const child = spawn(command, args, {
      env: phaseEnv,
      detached: process.platform !== "win32",
      stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    active.add(child);
    if (!inherit) {
      child.stdout?.on("data", (d) =>
        buffered ? chunks.push(["stdout", d]) : stdout.write(d)
      );
      child.stderr?.on("data", (d) =>
        buffered ? chunks.push(["stderr", d]) : stderr.write(d)
      );
    }
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      active.delete(child);
      resolve({
        name,
        start,
        end: Date.now(),
        status,
        lanes: readLaneTimings(laneFile),
        chunks,
      });
    };
    child.on("error", (err) => {
      const msg = `${err.message}\n`;
      if (buffered) chunks.push(["stderr", Buffer.from(msg)]);
      else stderr.write(msg);
      finish(1);
    });
    child.on("exit", (code, sig) => {
      const status = code ?? (sig ? 1 : 0);
      if (inherit) finish(status);
      else setTimeout(() => finish(status), 500).unref();
    });
    child.on("close", (code, sig) => finish(code ?? (sig ? 1 : 0)));
  });
}

export async function runWaves(options = {}) {
  const env = options.env ?? process.env;
  const phaseMap = new Map(options.phases ?? phases);
  const waveList =
    options.waves ??
    (env.DISPATCH_CI_SEQUENTIAL === "1"
      ? [...phaseMap.keys()].map((name) => [name])
      : waves);
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const timingFile = options.timingFile ?? env.DISPATCH_CI_TIMINGS;
  const owned = ownedEnvironment(env);
  const active = new Set();
  let signalCode = null;

  const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((sig) => {
    const fn = () => {
      if (signalCode !== null) return;
      signalCode = sig === "SIGINT" ? 130 : 143;
      for (const child of active) signalChild(child, "SIGTERM");
    };
    process.on(sig, fn);
    return [sig, fn];
  });

  const wallStart = Date.now();
  const results = [];
  let cleanupError = false;
  try {
    for (const wave of waveList) {
      if (signalCode !== null) break;
      const buffered = wave.length > 1;
      stdout.write(
        buffered
          ? `\n==> Starting parallel CI wave: ${wave.join(", ")}\n`
          : `\n==================== CI phase ${wave[0]} ====================\n`
      );
      const waveResults = await Promise.all(
        wave.map((name) =>
          runPhase(name, phaseMap.get(name), {
            env: owned.env,
            buffered,
            active,
            stdout,
            stderr,
          }).then((r) => {
            if (timingFile)
              appendFileSync(
                timingFile,
                JSON.stringify({
                  name: r.name,
                  start: r.start,
                  end: r.end,
                  ...(r.lanes ? { lanes: r.lanes } : {}),
                }) + "\n"
              );
            return r;
          })
        )
      );
      if (buffered) {
        for (const r of waveResults) {
          stdout.write(
            `\n==================== CI phase ${r.name} ====================\n`
          );
          for (const [stream, data] of r.chunks)
            (stream === "stderr" ? stderr : stdout).write(data);
        }
      }
      results.push(...waveResults);
      if (waveResults.some((r) => r.status !== 0)) break;
    }
  } finally {
    for (const [sig, fn] of handlers) process.off(sig, fn);
    try {
      killOwnedProcesses(owned.marker);
    } catch {
      stderr.write("Owned process cleanup failed\n");
      cleanupError = true;
    } finally {
      for (const child of active)
        if (child.exitCode === null && child.signalCode === null)
          signalChild(child, "SIGKILL");
    }
  }

  const wallMs = Date.now() - wallStart;
  if (results.length) {
    stdout.write(
      "\n==================== CI phase summary ====================\n"
    );
    for (const r of results) {
      stdout.write(
        `CI phase ${r.name}: ${((r.end - r.start) / 1000).toFixed(1)}s${r.status === 0 ? "" : ` (exit ${r.status})`}\n`
      );
      for (const lane of r.lanes ?? [])
        stdout.write(
          `  CI phase ${r.name} ${lane.name}: ${((lane.end - lane.start) / 1000).toFixed(1)}s\n`
        );
    }
    stdout.write(`CI phases wall: ${(wallMs / 1000).toFixed(1)}s\n`);
  }
  const failed = results.find((r) => r.status !== 0);
  return {
    status: cleanupError ? 1 : (signalCode ?? (failed ? failed.status : 0)),
    results,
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
  process.exitCode = (await runWaves()).status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
