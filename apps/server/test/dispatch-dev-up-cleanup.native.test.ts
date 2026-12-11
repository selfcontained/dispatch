import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ownedEnvironment,
  killOwnedProcesses,
} from "@dispatch/runner-utils/shared/process/owned-processes";
import {
  fixture,
  cleanups,
  readCalls,
  isCall,
  bin,
} from "./helpers/dispatch-dev-up-cleanup-fixture.js";
import { nativeChildLine } from "./helpers/native-script-cleanup.js";
import {
  cleanupNativeFixture,
  nativeDeadline,
  observeNativeProcessExits,
} from "./helpers/native-process-exits.js";

describe("dispatch-dev up native ownership", () => {
  it("detects a concurrent sibling that finished while this run waited for the lock", async () => {
    const f = fixture();
    mkdirSync(f.lockDir);
    writeFileSync(path.join(f.lockDir, "pid"), String(process.pid));
    writeFileSync(
      path.join(f.tools, "sleep"),
      `#!/bin/bash
exec node -e 'process.stdin.once("data", () => process.exit(0)); process.stdin.once("end", () => process.exit(0)); console.log("LOCK_WAITING");'
`,
      { mode: 0o755 }
    );
    const owned = ownedEnvironment({});
    const child = f.runAsync(owned.env as Record<string, string>);
    const closed = once(child, "close");
    const deadline = nativeDeadline();
    let stderr = "";
    child.stderr!.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    cleanups.push(async () => {
      deadline.close();
      await cleanupNativeFixture(
        () => {
          child.stdin!.destroy();
          killOwnedProcesses(owned.marker);
        },
        closed.catch(() => {})
      );
    });
    await deadline.wait(
      nativeChildLine(child, child.stdout!, /LOCK_WAITING\r?\n/)
    );
    // Publish before releasing the lock; no scheduling gap can expose no state.
    writeFileSync(f.state, `DEV_SUFFIX=${f.suffix}\nDEV_API_PID=\n`);
    rmSync(f.lockDir, { recursive: true, force: true });
    child.stdin!.write("\n");
    const [code] = await deadline.wait(closed);
    expect(code).not.toBe(0);
    expect(stderr).toContain(
      "created by a concurrent 'up' while this one waited for its lock"
    );
    expect(existsSync(f.calls)).toBe(false);
    expect(readFileSync(f.state, "utf8")).toContain(`DEV_SUFFIX=${f.suffix}`);
  });
  it.each(["SIGINT", "SIGTERM"] as const)(
    "cleans up and exits with the right code on %s while creating a fresh stack",
    async (signal) => {
      const f = fixture({
        up: `trap 'exit 130' INT; trap 'exit 143' TERM; printf 'COMPOSE_READY=%s\\n' "$$" >&3; IFS= read -r native_gate; exit 0`,
      });
      const owned = ownedEnvironment({});
      const child = f.runAsync(owned.env as Record<string, string>);
      const closed = once(child, "close");
      const deadline = nativeDeadline();
      let stderr = "";
      child.stderr!.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      let observer:
        | Awaited<ReturnType<typeof observeNativeProcessExits>>
        | undefined;
      let compose: number | undefined;
      cleanups.push(async () => {
        deadline.close();
        await cleanupNativeFixture(
          () => {
            child.stdin!.destroy();
            killOwnedProcesses(owned.marker);
          },
          closed.catch(() => {}),
          observer
        );
      });
      compose = Number(
        (
          await deadline.wait(
            nativeChildLine(
              child,
              child.stdio[3] as import("node:stream").Readable,
              /COMPOSE_READY=(\d+)\r?\n/
            )
          )
        )[1]
      );
      observer = await observeNativeProcessExits([compose], deadline.signal);
      // Arm the wrapper's trap while its foreground child is still blocked.
      child.kill(signal);
      process.kill(compose, signal);
      const [code] = await deadline.wait(closed);
      await deadline.wait(observer.exited);
      expect(code).toBe(signal === "SIGINT" ? 130 : 143);
      expect(stderr).toContain(`Interrupted (${signal})`);
      expect(readCalls(f.calls).some((line) => isCall(line, "down"))).toBe(
        true
      );
    }
  );
  it("stops its own already-running API process when a later step fails", async () => {
    const f = fixture({ up: "exit 0" });
    const logDir = `/tmp/dispatch-dev-${f.suffix}`;
    writeFileSync(
      path.join(f.tools, "pnpm"),
      `#!/bin/bash
case "$*" in
  "run dev") exec node -e "require('http').createServer((_, res) => res.end('{\\"status\\":\\"ok\\"}')).listen(Number(process.env.DISPATCH_PORT), '127.0.0.1')" ;;
  *"browser-extension package"*) printf 'PACKAGING_READY\\n' >&3; IFS= read -r native_gate <&4; echo 'fixture: extension packaging failed' >&2; exit 1 ;;
  *) exit 0 ;;
esac
`,
      { mode: 0o755 }
    );
    const owned = ownedEnvironment({ ...f.env, DISPATCH_HOST: "127.0.0.1" });
    const child = spawn(
      "/bin/bash",
      [bin, "up", "--suffix", f.suffix, "--no-seed"],
      {
        cwd: f.dir,
        env: owned.env,
        stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      }
    );
    const closed = once(child, "close");
    const deadline = nativeDeadline();
    let stdout = "";
    child.stdout!.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    let observer:
      | Awaited<ReturnType<typeof observeNativeProcessExits>>
      | undefined;
    let api: number | undefined;
    cleanups.push(async () => {
      deadline.close();
      await cleanupNativeFixture(
        () => {
          (child.stdio[4] as import("node:stream").Duplex).end();
          // Includes a surviving API holding FD3/FD4, even if packaging never
          // announced readiness. Stop all pipe writers before joining close.
          killOwnedProcesses(owned.marker);
        },
        closed.catch(() => {}),
        observer
      );
    });
    const apiReady = nativeChildLine(
      child,
      child.stdout!,
      /API server starting on port[^\n]*PID (\d+)/
    ).then((match) => {
      api = Number(match[1]);
      return api;
    });
    const packageReady = nativeChildLine(
      child,
      child.stdio[3] as import("node:stream").Readable,
      /PACKAGING_READY\n/
    );
    const [apiPid] = await deadline.wait(Promise.all([apiReady, packageReady]));
    observer = await observeNativeProcessExits([apiPid], deadline.signal);
    (child.stdio[4] as import("node:stream").Duplex).write("\n");
    const [code] = await deadline.wait(closed);
    await deadline.wait(observer.exited);
    expect(code).not.toBe(0);
    expect(readFileSync(path.join(logDir, "vite.log"), "utf8")).toContain(
      "fixture: extension packaging failed"
    );
    expect(stdout).toContain(`Stopped API server (PID ${api})`);
    expect([...observer.observed]).toEqual([api]);
  });
});
