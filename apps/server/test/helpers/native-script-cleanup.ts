/** OS-boundary witnesses shared by native shell-wrapper specs. */
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { expect } from "vitest";
import {
  ownedEnvironment,
  killOwnedProcesses,
} from "@dispatch/runner-utils/shared/process/owned-processes";
import {
  nativeKeepAlive,
  processTreeReady,
  readFixturePid,
  writeProcessTreeFixture,
} from "./process-tree-fixture.js";
import {
  cleanupNativeFixture,
  nativeDeadline,
  observeNativeProcessExits,
} from "./native-process-exits.js";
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
    runAsync(extraEnv: Record<string, string>): ReturnType<typeof spawn>;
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
  const owned = ownedEnvironment({});
  const child = fixture.runAsync(owned.env as Record<string, string>);
  const closed = once(child, "close");
  const deadline = nativeDeadline();
  const ready = processTreeReady(child);
  let observer:
    | Awaited<ReturnType<typeof observeNativeProcessExits>>
    | undefined;
  let pid: number | undefined;
  options.cleanups.push(async () => {
    deadline.close();
    await cleanupNativeFixture(
      () => {
        child.stdin?.destroy();
        killOwnedProcesses(owned.marker);
      },
      closed.catch(() => {}),
      observer
    );
  });
  let stderr = "";
  child.stderr!.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  pid = await deadline.wait(ready);
  expect(readFixturePid(tree.workerReadyFile)).toBe(pid);
  expect(readFixturePid(tree.launcherReadyFile)).toBe(pid);
  observer = await observeNativeProcessExits([pid], deadline.signal);
  child.kill(options.signal);
  const [code] = await deadline.wait(closed);
  if (options.stubborn) expect(existsSync(tree.markerFile)).toBe(false);
  else {
    expect(readFileSync(tree.markerFile, "utf8")).toContain(
      `worker-${options.signal}`
    );
    expect(stderr).toContain(
      `Interrupted (${options.signal}); forwarding to the running test process`
    );
  }
  await deadline.wait(observer.exited);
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
