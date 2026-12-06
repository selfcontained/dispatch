import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** A newline marks a complete publication; bare digit prefixes are not ready. */
export function readFixturePid(file: string): number | undefined {
  let contents: string;
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!/^[1-9]\d*\n$/.test(contents)) return undefined;
  const pid = Number(contents);
  return Number.isSafeInteger(pid) && pid <= 0x7fffffff ? pid : undefined;
}

/**
 * Writes a tiny two-process fixture standing in for a real test launcher
 * (bun's own `vitest` CLI, or Playwright's) forking a worker. The launcher
 * has NO signal handler at all — it dies immediately on SIGTERM/SIGINT via
 * Node's default disposition, exactly like a real launcher reported to
 * exit on TERM while leaving its own forked worker running untouched.
 * A fix that only signals the launcher's own PID (not its full descendant
 * tree) fails to reach the worker here exactly as it does in production.
 */
export function writeProcessTreeFixture(opts: { stubbornWorker?: boolean }) {
  const dir = mkdtempSync("/tmp/dispatch-process-tree-fixture-");
  const markerFile = path.join(dir, "marker.log");
  const workerReadyFile = path.join(dir, "worker-ready");
  const launcherReadyFile = path.join(dir, "launcher-ready");

  const workerScript = path.join(dir, "worker.js");
  writeFileSync(
    workerScript,
    `
const fs = require("fs");
const markerFile = ${JSON.stringify(markerFile)};
const readyFile = ${JSON.stringify(workerReadyFile)};
const stubborn = ${opts.stubbornWorker ? "true" : "false"};
if (!stubborn) {
  process.on("SIGTERM", () => {
    fs.appendFileSync(markerFile, "worker-SIGTERM\\n");
    process.exit(0);
  });
  process.on("SIGINT", () => {
    fs.appendFileSync(markerFile, "worker-SIGINT\\n");
    process.exit(0);
  });
} else {
  // Explicitly ignores both — only SIGKILL can end it, exercising the
  // bounded TERM-then-escalate-to-KILL path.
  process.on("SIGTERM", () => {});
  process.on("SIGINT", () => {});
}
fs.writeFileSync(readyFile + ".tmp", String(process.pid) + "\\n");
fs.renameSync(readyFile + ".tmp", readyFile);
process.stdout.write("WORKER_READY=" + process.pid + "\\n");
const { MessageChannel } = require("node:worker_threads");
globalThis.fixtureKeepAlive = new MessageChannel();
globalThis.fixtureKeepAlive.port1.on("message", () => {});
`
  );

  const launcherScript = path.join(dir, "launcher.js");
  writeFileSync(
    launcherScript,
    `
const { spawn } = require("child_process");
const fs = require("fs");
const worker = spawn(process.execPath, [${JSON.stringify(workerScript)}], {
  stdio: ["ignore", "pipe", "inherit"],
});
const readyFile = ${JSON.stringify(launcherReadyFile)};
fs.writeFileSync(readyFile + ".tmp", String(worker.pid) + "\\n");
fs.renameSync(readyFile + ".tmp", readyFile);
// Deliberately no signal handlers. The referenced worker keeps the launcher alive.
worker.stdout.pipe(process.stdout);
`
  );

  return {
    dir,
    launcherScript,
    markerFile,
    workerReadyFile,
    launcherReadyFile,
  };
}

/** Register immediately after spawn; stdout publishes only after signal handlers and both PID records. */
export async function processTreeReady(child: ChildProcess): Promise<number> {
  const closed = once(child, "close");
  let pending = "";
  let data!: (chunk: Buffer) => void;
  const ready = new Promise<number>((resolve) => {
    data = (chunk) => {
      pending += chunk.toString();
      const match = pending.match(/WORKER_READY=([1-9]\d*)\n/);
      if (match) resolve(Number(match[1]));
    };
    child.stdout!.on("data", data);
  });
  try {
    return await Promise.race([
      ready,
      closed.then(() => {
        throw new Error("Script exited before worker readiness");
      }),
    ]);
  } finally {
    child.stdout!.off("data", data);
  }
}
export const nativeKeepAlive =
  'const {MessageChannel} = require("node:worker_threads"); globalThis.fixtureKeepAlive = new MessageChannel(); globalThis.fixtureKeepAlive.port1.on("message", () => {});';
