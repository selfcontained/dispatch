import { once } from "node:events";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const bin = path.resolve(import.meta.dirname, "../../../bin/dispatch-dev");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(running: "true" | "false" | "missing" | "error") {
  const dir = mkdtempSync("/tmp/dispatch-restart-regression-");
  const suffix = path.basename(dir).toLowerCase();
  const state = `/tmp/dispatch-dev-${suffix}.env`;
  const logs = `/tmp/dispatch-dev-${suffix}`;
  const lock = `${logs}.create-lock`;
  cleanups.push(() => {
    for (const file of [dir, state, `${state}.restart-backup`, logs, lock])
      rmSync(file, { recursive: true, force: true });
  });
  const tools = path.join(dir, "bin");
  mkdirSync(tools);
  const calls = path.join(dir, "docker-calls");
  // Model Moby #50133: the list snapshot still says running after stop,
  // while exact inspection reads the current (locked) container state.
  writeFileSync(
    path.join(tools, "docker"),
    `#!/bin/bash
printf '%s\\n' "$*" >> "$DOCKER_CALLS"
case "$1 $2" in
  'ps -q') echo stale-running-container ;;
  'container inspect')
    [ "$4" = '{{.State.Running}}' ] || exit 91
    [ "$5" = "dispatch-postgres-$TEST_SUFFIX" ] || exit 92
    [ "$TEST_RUNNING" != missing ] || { echo "No such container" >&2; exit 1; }
    [ "$TEST_RUNNING" != error ] || { echo "daemon unavailable" >&2; exit 1; }
    echo "$TEST_RUNNING"
    ;;
  'compose version') exit 0 ;;
  compose*)
    [ -z "\${TEST_KILL_HOST_PID:-}" ] || kill -TERM "$TEST_KILL_HOST_PID"
    echo 'fixture: refusing to start real services' >&2; exit 42 ;;
  *) exit 93 ;;
esac
`,
    { mode: 0o755 }
  );
  const saved = [
    `DEV_SUFFIX=${suffix}`,
    `DEV_CWD=${dir}`,
    "DEV_DB_PORT=12345",
    "DEV_API_PID=",
    "DEV_VITE_PID=",
    `DEV_CONTAINER_SUFFIX=${suffix}`,
    `DEV_COMPOSE_PROJECT=dispatch-dev-${suffix}`,
    "DEV_NO_DB=0",
    "DEV_PRESERVE_AGENT_HOSTS=1",
    "",
  ].join("\n");
  writeFileSync(state, saved);
  const run = (command: "restart" | "status", killHostPid?: number) =>
    spawnSync("/bin/bash", [bin, command, "--suffix", suffix], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${tools}:${process.env.PATH}`,
        DOCKER_CALLS: calls,
        TEST_SUFFIX: suffix,
        TEST_RUNNING: running,
        TEST_KILL_HOST_PID: killHostPid ? String(killHostPid) : "",
      },
    });
  return { run, calls, state, saved, logs, lock, tools };
}

function startHost(logs: string): ChildProcess {
  const host = spawn(
    process.execPath,
    ["-e", "process.on('message', () => process.send('pong'))"],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] }
  );
  const closed = once(host, "close");
  void closed.catch(() => {});
  cleanups.push(async () => {
    if (host.exitCode === null && host.signalCode === null)
      host.kill("SIGKILL");
    await closed.catch(() => {});
  });
  const agentDir = path.join(logs, "agents", "fixture-host");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "host.pid"), String(host.pid));
  return host;
}

function assertHostResponsive(host: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    // PID existence alone can report a zombie while spawnSync prevents Node
    // from reaping it. A fresh reply proves the preserved host is still working.
    const finish = (error?: Error) => {
      clearTimeout(timer);
      host.off("message", onMessage);
      host.off("exit", onExit);
      host.off("error", onExit);
      if (error) reject(error);
      else resolve();
    };
    const onMessage = (message: unknown) => {
      if (message === "pong") finish();
    };
    const onExit = () => finish(new Error("host is not responsive"));
    const timer = setTimeout(onExit, 5_000);
    host.on("message", onMessage);
    host.once("exit", onExit);
    host.once("error", onExit);
    host.send!("ping", (error) => {
      if (error) onExit();
    });
  });
}

describe("dev database state after stop", () => {
  it.each(["false", "missing", "error"] as const)(
    "recovers a %s container despite a stale running list, preserving hosts",
    async (running) => {
      const { run, calls, state, saved, logs } = fixture(running);
      const host = startHost(logs);
      await assertHostResponsive(host);

      const result = run("restart");
      expect(result.stdout).toContain(
        "recreating it without stopping agent hosts"
      );
      // Stop at Compose rather than launching services; recovery must keep
      // both the working host and the old cleanup state even on startup failure.
      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain(
        "fixture: refusing to start real services"
      );
      await assertHostResponsive(host);
      expect(readFileSync(state, "utf8")).toBe(saved);
      const dockerCalls = readFileSync(calls, "utf8");
      expect(dockerCalls).toContain("container inspect");
      expect(dockerCalls).not.toContain("down");
    }
  );

  it("restores the saved state and releases the lock if log creation fails", () => {
    const { run, state, saved, logs, lock, tools } = fixture("true");
    writeFileSync(
      path.join(tools, "mkdir"),
      `#!/bin/bash
if [ "$1" = -p ] && [ "$2" = "${logs}" ]; then
  echo "fixture: cannot create log directory" >&2
  exit 73
fi
exec /bin/mkdir "$@"
`,
      { mode: 0o755 }
    );

    const result = run("restart");

    expect(result.status).toBe(73);
    expect(result.stderr).toContain("fixture: cannot create log directory");
    expect(readFileSync(state, "utf8")).toBe(saved);
    expect(existsSync(lock)).toBe(false);
  });

  it("rejects a host killed during restart even before Node reaps it", async () => {
    const { run, logs } = fixture("false");
    const host = startHost(logs);
    await assertHostResponsive(host);

    const result = run("restart", host.pid);
    expect(result.stdout).toContain(
      "recreating it without stopping agent hosts"
    );
    expect(result.status).not.toBe(0);
    await expect(assertHostResponsive(host)).rejects.toThrow(
      "host is not responsive"
    );
  });

  it.each([
    ["true", "running"],
    ["false", "stopped"],
    ["missing", "stopped"],
    ["error", "stopped"],
  ] as const)("reports a %s container as %s", (running, status) => {
    const { run } = fixture(running);
    const result = run("status");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`db:   ${status}`);
  });
});
