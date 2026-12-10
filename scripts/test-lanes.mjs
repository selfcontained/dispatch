import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";
import {
  killOwnedProcesses,
  ownedEnvironment,
  ownedProcessPids,
} from "../packages/runner-utils/src/shared/process/owned-processes.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const DEFAULT_GRACE_MS = 15000;

export function resolveLaneWorkerCaps(cpus = availableParallelism()) {
  return {
    server: Math.max(3, Math.min(5, Math.floor((cpus * 5) / 16))),
    runner: Math.max(1, Math.min(2, Math.floor(cpus / 6))),
  };
}

// Partition tests into three balanced lanes so web Vitest runs independently of
// the runner package suites and the isolated server suite. Ordered C, B, A so
// buffered output prints each lane whole in deterministic order.
// Web intentionally keeps the bounded `maxWorkers: 2` from apps/web/vitest.config.ts
// so shared hosts stay within memory headroom while server and runner are capped
// via `pnpm --filter <pkg> run test --maxWorkers=<N>` (no `--`, which pnpm 9
// forwards literally and Vitest ignores).
export function buildDefaultLanes(cpus = availableParallelism()) {
  const caps = resolveLaneWorkerCaps(cpus);
  return [
    {
      id: "laneC",
      name: "lane C (keys, runner, parity, extension)",
      commands: [
        {
          name: "runner-tunnel",
          command: "pnpm",
          args: ["run", "test:runner-tunnel"],
        },
        {
          name: "runner-update-keys",
          command: "pnpm",
          args: ["run", "test:runner-update-keys"],
        },
        {
          name: "runner-protocol",
          command: "pnpm",
          args: ["--filter", "@dispatch/runner-protocol", "run", "test"],
          concurrentArgs: [`--maxWorkers=${caps.runner}`],
        },
        {
          name: "runner-client",
          command: "pnpm",
          args: ["--filter", "@dispatch/runner-client", "run", "test"],
          concurrentArgs: [`--maxWorkers=${caps.runner}`],
        },
        {
          name: "runner",
          command: "pnpm",
          args: ["--filter", "@dispatch/runner", "run", "test"],
          concurrentArgs: [`--maxWorkers=${caps.runner}`],
        },
        {
          name: "runner-conformance",
          command: "pnpm",
          args: ["--filter", "@dispatch/runner-conformance", "run", "test"],
          concurrentArgs: [`--maxWorkers=${caps.runner}`],
        },
        {
          name: "runner-host",
          command: "pnpm",
          args: ["--filter", "@dispatch/runner-host", "run", "test"],
          concurrentArgs: [`--maxWorkers=${caps.runner}`],
        },
        {
          name: "local-parity",
          command: "pnpm",
          args: ["run", "test:local-parity"],
        },
        {
          name: "browser-extension",
          command: "pnpm",
          args: ["--filter", "@dispatch/browser-extension", "run", "test"],
        },
      ],
    },
    {
      id: "laneB",
      name: "lane B (web)",
      commands: [
        {
          name: "web",
          command: "pnpm",
          args: ["--filter", "@dispatch/web", "run", "test"],
        },
      ],
    },
    {
      id: "laneA",
      name: "lane A (server)",
      commands: [
        {
          name: "server",
          command: "pnpm",
          args: ["--filter", "@dispatch/server", "run", "test"],
          concurrentArgs: [`--maxWorkers=${caps.server}`],
        },
      ],
    },
  ];
}

export const DEFAULT_LANES = buildDefaultLanes();

function appendText(chunks, stream, text) {
  chunks.push({ stream, data: Buffer.from(text) });
}

function flushChunks(chunks, stdout, stderr) {
  for (const { stream, data } of chunks) {
    (stream === "stderr" ? stderr : stdout).write(data);
  }
}

function resolveGraceMs(graceMs, env) {
  if (typeof graceMs === "number" && Number.isFinite(graceMs) && graceMs >= 0) {
    return graceMs;
  }
  const raw = env.DISPATCH_TEST_LANES_GRACE_MS;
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

function onceStreamEnd(stream) {
  if (!stream) return Promise.resolve();
  if (stream.readableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once("end", resolve);
    stream.once("close", resolve);
  });
}

function runCommandStep(
  step,
  { env, buffered, activeChildren, chunks, isAborted }
) {
  return new Promise((resolve) => {
    const args =
      buffered && Array.isArray(step.concurrentArgs)
        ? [...(step.args ?? []), ...step.concurrentArgs]
        : (step.args ?? []);
    const child = spawn(step.command, args, {
      env,
      cwd: step.cwd,
      detached: process.platform !== "win32",
      stdio: buffered ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    activeChildren.add(child);
    if (buffered) {
      child.stdout?.on("data", (data) =>
        chunks.push({ stream: "stdout", data })
      );
      child.stderr?.on("data", (data) =>
        chunks.push({ stream: "stderr", data })
      );
    }
    const streamsEnd = buffered
      ? Promise.all([onceStreamEnd(child.stdout), onceStreamEnd(child.stderr)])
      : Promise.resolve();

    let settled = false;
    const finish = async (status) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      if (buffered && !isAborted()) {
        // Let OS pipe buffers finish draining after exit without hanging on
        // detached descendants that inherited stdout/stderr.
        await Promise.race([
          streamsEnd,
          new Promise((r) => setTimeout(r, 500)),
        ]);
      }
      resolve(status);
    };
    child.on("error", (error) => {
      const message = `${error.message}\n`;
      if (buffered) appendText(chunks, "stderr", message);
      else process.stderr.write(message);
      void finish(1);
    });
    child.on("exit", (code, signal) => {
      void finish(code ?? (signal ? 1 : 0));
    });
  });
}

async function runLane(lane, options) {
  const { env, buffered, activeChildren, isAborted, stdout } = options;
  const chunks = [];
  const start = Date.now();
  let status = 0;

  for (const step of lane.commands) {
    if (isAborted()) {
      status = status || 1;
      break;
    }
    const banner = `\n==> [${lane.name}] ${step.name}\n`;
    if (buffered) appendText(chunks, "stdout", banner);
    else stdout.write(banner);

    const stepStatus = await runCommandStep(step, {
      env,
      buffered,
      activeChildren,
      chunks,
      isAborted,
    });
    if (stepStatus !== 0) {
      status = stepStatus;
      break;
    }
  }

  return {
    id: lane.id,
    name: lane.name,
    start,
    end: Date.now(),
    status,
    chunks,
  };
}

function formatSummary(results, wallMs) {
  const parts = results.map(
    ({ name, start, end, status }) =>
      `${name}: ${((end - start) / 1000).toFixed(1)}s (${status === 0 ? "pass" : `exit ${status}`})`
  );
  parts.push(`wall: ${(wallMs / 1000).toFixed(1)}s`);
  return `\nTest lanes: ${parts.join("; ")}\n`;
}

/**
 * Runs test lanes concurrently (or sequentially when `sequential` /
 * `DISPATCH_TEST_LANES=1` is set), buffering per lane in concurrent mode so
 * output is never interleaved across lanes.
 */
export async function runLanes(options = {}) {
  const env = options.env ?? process.env;
  const lanes = options.lanes ?? DEFAULT_LANES;
  const sequential = options.sequential ?? env.DISPATCH_TEST_LANES === "1";
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const timingFile = options.timingFile ?? env.DISPATCH_TEST_LANES_TIMINGS;
  const graceMs = resolveGraceMs(options.graceMs, env);
  const owned = ownedEnvironment(env);
  const activeChildren = new Set();

  let signalExitCode = null;
  let drainPromise = null;
  const signalHandlers = [];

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

  const handleSignal = (signal) => {
    if (signalExitCode !== null) return;
    signalExitCode = signal === "SIGINT" ? 130 : 143;
    for (const child of activeChildren) {
      // Signal the detached process group so pnpm -> sh -c -> script all receive
      // SIGTERM (e.g. server-tests-isolated.sh Docker Postgres teardown).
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
  let results = [];
  let cleanupError = false;

  try {
    if (sequential) {
      for (const lane of lanes) {
        if (signalExitCode !== null) break;
        const result = await runLane(lane, {
          env: owned.env,
          buffered: false,
          activeChildren,
          isAborted: () => signalExitCode !== null,
          stdout,
        });
        results.push(result);
        if (result.status !== 0) break;
      }
    } else {
      results = await Promise.all(
        lanes.map((lane) =>
          runLane(lane, {
            env: owned.env,
            buffered: true,
            activeChildren,
            isAborted: () => signalExitCode !== null,
            stdout,
          })
        )
      );
    }
    if (drainPromise) await drainPromise;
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

  if (!sequential) {
    for (const result of results) {
      stdout.write(
        `\n==================== ${result.name} ====================\n`
      );
      flushChunks(result.chunks, stdout, stderr);
    }
  }

  const wallMs = Date.now() - wallStart;
  if (results.length > 0) {
    stdout.write(formatSummary(results, wallMs));
  }

  if (timingFile) {
    const payload = {
      wallMs,
      lanes: results.map(({ id, name, start, end, status }) => ({
        id,
        name,
        start,
        end,
        status,
      })),
    };
    writeFileSync(timingFile, JSON.stringify(payload) + "\n", "utf8");
  }

  if (cleanupError) return { status: 1, results, wallMs };
  if (signalExitCode !== null)
    return { status: signalExitCode, results, wallMs };
  const failed = results.find((result) => result.status !== 0);
  return { status: failed ? failed.status : 0, results, wallMs };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { status } = await runLanes();
  process.exitCode = status;
}
