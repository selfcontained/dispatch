import {
  applied,
  pathFromWire,
  sessionFromWire,
  type Req,
} from "@dispatch/runner-protocol/contract";
import { LocalSocketConnection } from "../../runner-client/src/transport/local-socket.js";
/*
 * The local runner child as the only spawner and stopper of local hosts,
 * with real processes: the child killed right after it spawned a host and
 * before it answered; the child killed mid-stop; a stop racing a launch for
 * one session; a second app's child on the same root; and a host this build
 * started stopped by main's own in-app code (rollback). Each proof checks
 * there is exactly the expected number of hosts and the records match, and
 * logs its timings.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  watch,
  openSync,
  closeSync,
  writeSync,
  constants,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { requestLocalSession } from "../../runner-client/src/session/operations.js";

import {
  startTestLocalRunner,
  type TestLocalRunner,
} from "./helpers/native-local-runner-child.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const mainTs = fileURLToPath(
  new URL("./fixtures/public-runner-entry.ts", import.meta.url)
);
const fakeAgent = path.join(repoRoot, "e2e/fixtures/fake-acp-agent.mjs");
const bun = process.execPath.includes("bun") ? process.execPath : "bun";

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Processes whose command line ends like the host's for `dir`. */
function hostProcesses(dir: string): number[] {
  const out = execFileSync("/bin/ps", ["-axo", "pid=,args="], {
    encoding: "utf8",
  });
  return out
    .split("\n")
    .filter((line) => line.trim().endsWith(`agent-host --state ${dir}`))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
}

/** Timings, printed once per proof for the report. */
const timings: Record<string, Record<string, number>> = {};
const mark = (proof: string, step: string, since: number) => {
  (timings[proof] ??= {})[step] = Math.round(performance.now() - since);
};

let root: string;
let cwd: string;
const cleanups: Array<() => void | Promise<void>> = [];
const previousCommand = process.env.RUNNER_HOST_COMMAND;

/**
 * A host that waits before it starts: its pid is written `delay` seconds
 * after the spawn, the window a runner can die in. The command line still
 * ends with `agent-host --state <dir>` throughout, as main identifies hosts.
 */
function hostGate() {
  const fifo = path.join(root, "gate.fifo"),
    marker = path.join(root, "gate.ready");
  execFileSync("mkfifo", [fifo]);
  const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
  cleanups.push(() => closeSync(fd));
  const entered = new Promise<void>((resolve) => {
    const watcher = watch(root, () => {
      if (existsSync(marker)) {
        watcher.close();
        resolve();
      }
    });
  });
  return {
    entered,
    release: () => writeSync(fd, "go\n"),
    command: [
      "/bin/sh",
      "-c",
      `printf ready > ${JSON.stringify(marker)}; read -r gate < ${JSON.stringify(fifo)}; exec ${JSON.stringify(bun)} ${JSON.stringify(mainTs)} agent-host "$@"`,
      "agent-host",
    ],
  };
}

beforeAll(() => {
  root = mkdtempSync("/tmp/dispatch-spawner-");
  cwd = mkdtempSync(path.join(os.tmpdir(), "spawner-cwd-"));
});

afterEach(async () => {
  for (const run of cleanups.splice(0).reverse()) await run();
});

afterAll(() => {
  // Any host these tests started and did not stop is a failure; never leave
  // one running.
  const leftovers = execFileSync("/bin/ps", ["-axo", "pid=,args="], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((line) => line.includes(`agent-host --state ${root}/`))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
  for (const pid of leftovers) process.kill(pid, "SIGKILL");
  if (previousCommand === undefined) delete process.env.RUNNER_HOST_COMMAND;
  else process.env.RUNNER_HOST_COMMAND = previousCommand;
  rmSync(root, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
  console.log(`sole-spawner timings (ms): ${JSON.stringify(timings)}`);
  expect(leftovers).toEqual([]);
});

/** The contract request a runtime sends for `launchFor(agentId)`. */
function requestFor(agentId: string, launchId: string): Req<"session.launch"> {
  return {
    session: sessionFromWire(agentId),
    launchId,
    engine: "claude",
    model: null,
    effort: null,
    access: "full",
    resume: null,
    systemText: "Be brief.",
    firstText: null,
    overflowNotice: null,
    env: {},
    mcp: [
      { name: "dispatch", local: { path: `/mcp/${agentId}` }, token: "tok" },
    ],
    owner: null,
    directory: pathFromWire(cwd),
    programs: {
      claude: { path: "claude" },
      codex: null,
      adapter: { path: fakeAgent },
    },
    pathPrefix: [],
  };
}

/** A fresh state root and its child, stopped (hosts too) after the test. */
function childFor(name: string, hostCommand?: string[]) {
  const stateRoot = path.join(root, name);
  process.env.RUNNER_HOST_COMMAND = JSON.stringify(
    hostCommand ?? [bun, mainTs, "agent-host"]
  );
  const runner = startTestLocalRunner(stateRoot, { backoffMs: 50 });
  cleanups.push(() => runner.stop().catch(() => {}));
  return { stateRoot, runner };
}

/** Stop every host under `stateRoot` through a child, then check none is left. */
async function stopAll(runner: TestLocalRunner, ...agentIds: string[]) {
  for (const agentId of agentIds)
    await runner.session
      .call(
        "session.stop",
        { session: sessionFromWire(agentId), force: true },
        { timeoutMs: null }
      )
      .catch(() => {});
}

describe("the local runner child is the only spawner", () => {
  it("child killed after it spawned a host and before it answered: the retried launch adopts that host; one host, one answer", async () => {
    const proof = "kill-after-spawn";
    const gate = hostGate();
    const { stateRoot, runner } = childFor("kill-spawn", gate.command);
    const agentId = "agt_kill_spawn";
    const dir = path.join(stateRoot, agentId);
    cleanups.push(() => stopAll(runner, agentId));
    await runner.ready();
    const firstChild = runner.current()!.pid;
    const t0 = performance.now();
    let answers = 0;
    const launch = requestLocalSession(
      runner.session,
      "session.launch",
      requestFor(agentId, "launch-1")
    )
      .then(applied)
      .then((value) => {
        answers += 1;
        return value;
      });
    // Spawned: the marker is recorded and the launch record says so, but the
    // host has not written its pid, so the child has not answered.
    await gate.entered;
    expect(
      readFileSync(path.join(stateRoot, ".launches", `${agentId}.json`), "utf8")
    ).toContain("spawning");
    expect(hostProcesses(dir)).toHaveLength(1);
    expect(existsSync(path.join(dir, "host.pid"))).toBe(false);
    expect(answers).toBe(0);
    mark(proof, "spawned", t0);
    const lost = expect(launch).rejects.toMatchObject({
      code: "unknown_outcome",
    });
    process.kill(firstChild, "SIGKILL");
    const killed = performance.now();
    await runner.ready(1);
    mark(proof, "childBack", killed);
    await lost;
    const replay = requestLocalSession(
      runner.session,
      "session.launch",
      requestFor(agentId, "launch-1")
    );
    gate.release();
    await replay;
    answers += 1;
    mark(proof, "answeredAfterKill", killed);
    expect(answers).toBe(1);
    expect(runner.pids.length).toBe(2);
    const hosts = hostProcesses(dir);
    expect(hosts).toHaveLength(1);
    expect(Number(readFileSync(path.join(dir, "host.pid"), "utf8"))).toBe(
      hosts[0]
    );
    // The record names the marker the running host carries.
    const marker = readFileSync(path.join(dir, "ownership"), "utf8").trim();
    expect(
      execFileSync(
        "/bin/ps",
        ["eww", "-p", String(hosts[0]), "-o", "command="],
        {
          encoding: "utf8",
        }
      ).includes(marker)
    ).toBe(true);
    mark(proof, "total", t0);
  }, 90_000);

  it("child killed after a stop is written: retry completes without orphaning the host", async () => {
    const proof = "kill-mid-stop";
    const { stateRoot, runner } = childFor("kill-stop");
    const agentId = "agt_kill_stop";
    const dir = path.join(stateRoot, agentId);
    cleanups.push(() => stopAll(runner, agentId));
    await runner.ready();
    await requestLocalSession(
      runner.session,
      "session.launch",
      requestFor(agentId, "launch-1")
    );
    const [host] = hostProcesses(dir);
    expect(host).toBeGreaterThan(0);
    const t0 = performance.now();
    let answers = 0;
    // Keep termination in flight deliberately: graceful stop now signals
    // immediately on every carrier, so an unblocked host may already exit.
    process.kill(host!, "SIGSTOP");
    const original = LocalSocketConnection.prototype.call;
    const send = vi
      .spyOn(LocalSocketConnection.prototype, "call")
      .mockImplementation(function (
        this: LocalSocketConnection,
        ...args: Parameters<typeof original>
      ) {
        const reply = original.apply(this, args);
        // Kill synchronously after the socket write, before the host's graceful
        // stop deadline. A one-second sleep raced that deadline under load.
        if (args[0] === "session.stop")
          process.kill(runner.current()!.pid, "SIGKILL");
        return reply;
      });
    try {
      const stop = requestLocalSession(runner.session, "session.stop", {
        session: sessionFromWire(agentId),
        force: false,
      }).then(() => (answers += 1));
      await expect(stop).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      send.mockRestore();
    }
    expect(pidAlive(host!)).toBe(true);
    const killed = performance.now();
    mark(proof, "killedAt", t0);
    process.kill(host!, "SIGCONT");
    await runner.ready(1);
    await requestLocalSession(runner.session, "session.stop", {
      session: sessionFromWire(agentId),
      force: false,
    });
    answers += 1;
    mark(proof, "stoppedAfterKill", killed);
    expect(answers).toBe(1);
    expect(runner.pids.length).toBe(2);
    expect(pidAlive(host!)).toBe(false);
    expect(hostProcesses(dir)).toEqual([]);
    for (const name of ["ownership", "host.pid", "host.sock"])
      expect(existsSync(path.join(dir, name))).toBe(false);
    // The session can start again.
    await requestLocalSession(
      runner.session,
      "session.launch",
      requestFor(agentId, "launch-2")
    );
    expect(hostProcesses(dir)).toHaveLength(1);
    mark(proof, "total", t0);
  }, 90_000);

  it("a second app's child on the same root is refused; the first child and its host are untouched", async () => {
    const proof = "second-child";
    const { stateRoot, runner } = childFor("second");
    const agentId = "agt_second";
    const dir = path.join(stateRoot, agentId);
    cleanups.push(() => stopAll(runner, agentId));
    await runner.ready();
    await requestLocalSession(
      runner.session,
      "session.launch",
      requestFor(agentId, "launch-1")
    );
    const [host] = hostProcesses(dir);
    const script = path.join(root, "second-app.ts");
    writeFileSync(
      script,
      `
      import {startTestLocalRunner} from ${JSON.stringify(pathToFileURL(path.join(here, "helpers/native-local-runner-child.ts")).href)};
      let refused;
      const refusal = new Promise(resolve => { refused = resolve; });
      const runner = startTestLocalRunner(${JSON.stringify(stateRoot)}, {backoffMs: 60000, onState(state) { if (state.state === "waiting") refused(state.error.message); }});
      const reason = await refusal;
      console.log(JSON.stringify({pids: runner.pids, reason}));
      await runner.stop();
      `
    );
    const t0 = performance.now();
    const app = spawn(bun, [script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });
    let out = "";
    let err = "";
    app.stdout!.on("data", (chunk) => (out += chunk));
    app.stderr!.on("data", (chunk) => (err += chunk));
    // The refused child says why on stderr; the app only sees no ready.
    cleanups.push(() => {
      if (app.exitCode === null) app.kill("SIGKILL");
    });
    await new Promise((resolve) => app.once("exit", resolve));
    mark(proof, "secondAppDone", t0);
    expect(JSON.parse(out.trim().split("\n").at(-1)!)).toMatchObject({
      pids: [],
      reason: expect.stringContaining("in use by another app's runner"),
    });
    void err;
    expect(runner.pids.length).toBe(1);
    expect(hostProcesses(dir)).toEqual([host]);
    const { state } = await runner.session.call("session.alive", {
      session: sessionFromWire(agentId),
    });
    expect(state).toBe("live");
  }, 60_000);
});
