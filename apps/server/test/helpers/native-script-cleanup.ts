/** OS-boundary witnesses shared by native shell-wrapper specs. */
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { expect } from "vitest";
import {
  nativeKeepAlive,
  processTreeReady,
  readFixturePid,
  writeProcessTreeFixture,
} from "./process-tree-fixture.js";
import { observeNativeProcessExits } from "./native-process-exits.js";
export const shellQuote = (value: string) =>
  "'" + value.replaceAll("'", "'\\''") + "'";
export function nativePidLive(pid: number) {
  try {
    const state = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return state !== "" && !state.startsWith("Z");
  } catch {
    return false;
  }
}
export async function assertScriptTreeCleanup(options: {
  signal: "SIGINT" | "SIGTERM";
  stubborn?: boolean;
  cleanups: Array<() => void | Promise<void>>;
  fixture(command: string): {
    runAsync(): ReturnType<typeof spawn>;
    calls: string;
  };
}) {
  const tree = writeProcessTreeFixture({ stubbornWorker: options.stubborn });
  options.cleanups.push(() =>
    rmSync(tree.dir, { recursive: true, force: true })
  );
  const fixture = options.fixture(
    `exec node ${shellQuote(tree.launcherScript)}`
  );
  const sentinel = spawn(process.execPath, ["-e", nativeKeepAlive], {
    stdio: "ignore",
  });
  const sentinelClosed = once(sentinel, "close");
  options.cleanups.push(async () => {
    if (sentinel.exitCode === null) sentinel.kill("SIGKILL");
    await sentinelClosed;
  });
  const child = fixture.runAsync();
  const closed = once(child, "close");
  const ready = processTreeReady(child);
  let observer:
    | Awaited<ReturnType<typeof observeNativeProcessExits>>
    | undefined;
  let pid: number | undefined;
  options.cleanups.push(async () => {
    child.stdin?.destroy();
    if (child.exitCode === null) child.kill("SIGKILL");
    if (pid && !observer?.observed.has(pid) && nativePidLive(pid))
      process.kill(pid, "SIGKILL");
    await closed.catch(() => {});
    await observer?.close();
  });
  let stderr = "";
  child.stderr!.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  pid = await ready;
  expect(readFixturePid(tree.workerReadyFile)).toBe(pid);
  expect(readFixturePid(tree.launcherReadyFile)).toBe(pid);
  observer = await observeNativeProcessExits([pid]);
  child.kill(options.signal);
  const [code] = await closed;
  if (options.stubborn) expect(existsSync(tree.markerFile)).toBe(false);
  else {
    expect(readFileSync(tree.markerFile, "utf8")).toContain(
      `worker-${options.signal}`
    );
    expect(stderr).toContain(
      `Interrupted (${options.signal}); forwarding to the running test process`
    );
  }
  await observer.exited;
  expect([...observer.observed]).toEqual([pid]);
  expect(code).toBe(options.signal === "SIGINT" ? 130 : 143);
  expect(
    readFileSync(fixture.calls, "utf8")
      .trim()
      .split("\n")
      .some((line) => ` ${line} `.includes(" down "))
  ).toBe(true);
  expect(nativePidLive(sentinel.pid!)).toBe(true);
}

export async function nativeChildLine(
  child: ReturnType<typeof spawn>,
  stream: import("node:stream").Readable,
  pattern: RegExp
): Promise<RegExpMatchArray> {
  const closed = once(child, "close");
  let pending = "";
  let data!: (chunk: Buffer) => void;
  const ready = new Promise<RegExpMatchArray>((resolve) => {
    data = (chunk) => {
      pending += chunk.toString();
      const match = pending.match(pattern);
      if (match) resolve(match);
    };
    stream.on("data", data);
  });
  try {
    return await Promise.race([
      ready,
      closed.then(() => {
        throw new Error(`Script exited before ${pattern}`);
      }),
    ]);
  } finally {
    stream.off("data", data);
  }
}
