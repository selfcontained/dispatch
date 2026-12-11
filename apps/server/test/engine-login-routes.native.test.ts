/** One OS witness for auth-only argv and closing the app's owned login process. */
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";
import {
  ownedEnvironment,
  killOwnedProcesses,
} from "@dispatch/runner-utils/shared/process/owned-processes";
import { startPublicRunner } from "./helpers/public-runner.js";
import { localLaunchSettings } from "../src/agents/acp/launch-env.js";
import { buildEngineLoginApp } from "./engine-login-golden-setup.js";
import {
  nativeDeadline,
  observeNativeProcessExits,
} from "./helpers/native-process-exits.js";
import { shellQuote } from "./helpers/native-script-cleanup.js";

it("runs only the CLI sign-in checks and reaps an active login when the app closes", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "login-route-native-"));
  const home = path.join(dir, "home");
  mkdirSync(home);
  const calls = path.join(dir, "calls.log");
  const pidFile = path.join(dir, "login.pid");
  const owned = ownedEnvironment({
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  });
  const script = path.join(dir, "cli.mjs");
  writeFileSync(
    script,
    `
import fs from "node:fs";
const args = process.argv.slice(2).join(" ");
fs.appendFileSync(${JSON.stringify(calls)}, args + "\\n");
if (args === "--version") console.log("1.2.3");
else if (args === "auth status --json") console.log(JSON.stringify({ loggedIn: true, email: "me@example.com" }));
else if (args === "login status") console.log("Logged in using ChatGPT");
else if (args === "auth login") {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  process.stdout.write("Opening browser to sign in…\\nhttps://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz\\n");
  process.stdin.resume();
  process.stdin.once("end", () => process.exit(0));
} else process.exit(2);
`
  );
  const shim = (name: string) => {
    const bin = path.join(dir, name);
    // The capability is restored at exec even if the workload environment
    // intentionally filters controller-only variables.
    writeFileSync(
      bin,
      `#!/bin/sh\nexport ${owned.marker}\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
      { mode: 0o755 }
    );
    return bin;
  };
  const claude = shim("claude");
  const codex = shim("codex");
  const app = Fastify();
  const deadline = nativeDeadline();
  let runner: Awaited<ReturnType<typeof startPublicRunner>> | undefined;
  let observed:
    | Awaited<ReturnType<typeof observeNativeProcessExits>>
    | undefined;
  let closing: Promise<void> | undefined;
  try {
    runner = await deadline.wait(
      startPublicRunner({
        env: owned.env as Record<string, string>,
        launchEnvironment: JSON.stringify(
          localLaunchSettings({
            filesRoot: home,
            dispatchBinDir: home,
            tls: undefined,
            claudeBin: claude,
            codexBin: codex,
            opencodeBin: path.join(dir, "missing-opencode"),
            antigravityBin: path.join(dir, "missing-antigravity"),
            acpAdapter: undefined,
          })
        ),
      })
    );
    await buildEngineLoginApp(app, { calls: runner.engines });
    // Invalidate any warm version cache without relying on wall-clock time.
    for (const bin of [claude, codex]) {
      const info = statSync(bin);
      utimesSync(bin, info.atime, new Date(info.mtimeMs + 1_000));
    }
    rmSync(calls, { force: true });
    const auth = await deadline.wait(
      app.inject({ method: "GET", url: "/api/v1/system/engines/auth" })
    );
    expect(auth.statusCode).toBe(200);
    expect(readFileSync(calls, "utf8").trim().split("\n").sort()).toEqual([
      "auth status --json",
      "login status",
    ]);
    const start = await deadline.wait(
      app.inject({
        method: "POST",
        url: "/api/v1/system/engines/claude/login",
        payload: {},
      })
    );
    expect(start.statusCode).toBe(200);
    const login = start.json().login;
    expect(login.status).toBe("waiting");
    // The CLI publishes its PID before the link that releases Start.
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    observed = await observeNativeProcessExits([pid], deadline.signal);
    closing = app.close();
    await deadline.wait(closing);
    await deadline.wait(observed.exited);
    expect([...observed.observed]).toEqual([pid]);
    expect(
      await deadline.wait(
        runner.engines.call("engine.login.status", { loginId: login.id })
      )
    ).toMatchObject({ status: "cancelled" });
  } finally {
    deadline.close();
    closing ??= app.close();
    try {
      // Stop every owned pipe writer before joining app/runner teardown.
      killOwnedProcesses(owned.marker);
      await runner?.stop();
      await closing.catch(() => {});
    } finally {
      await observed?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
