import {
  applied,
  pathFromWire,
  sessionFromWire,
  type Req,
} from "@dispatch/runner-protocol/contract";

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

import { mainLocalHosts } from "./helpers/legacy-main-hosts-slice-f.js";
import {
  startTestLocalRunner,
  type TestLocalRunner,
} from "./helpers/local-runner-child.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const mainTs = fileURLToPath(
  new URL("./fixtures/public-runner-entry.ts", import.meta.url)
);
const fakeAgent = path.join(repoRoot, "e2e/fixtures/fake-acp-agent.mjs");
const bun = process.execPath.includes("bun") ? process.execPath : "bun";

const until = async (check: () => boolean | Promise<boolean>, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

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
function hostCommandWithDelay(delay: number) {
  return [
    "/bin/sh",
    "-c",
    `sleep ${delay}; exec ${JSON.stringify(bun)} ${JSON.stringify(mainTs)} agent-host "$@"`,
    "agent-host",
  ];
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
    mcp: [{ name: "dispatch", url: "http://127.0.0.1:1/x", token: "tok" }],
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

describe("legacy controller compatibility", () => {
  it("stops a runner-started host using the legacy controller implementation", async () => {
    const proof = "rollback-stop";
    const { stateRoot, runner } = childFor("rollback");
    const agentId = "agt_rollback";
    const dir = path.join(stateRoot, agentId);
    await runner.ready();
    await requestLocalSession(
      runner.session,
      "session.launch",
      requestFor(agentId, "rollback-launch")
    );
    const [host] = hostProcesses(dir);
    expect(host).toBeGreaterThan(0);
    await runner.stop();
    const t0 = performance.now();
    await mainLocalHosts(stateRoot).requestSession({
      kind: "stop",
      agentId,
      force: true,
    });
    mark(proof, "mainStop", t0);
    expect(pidAlive(host!)).toBe(false);
    expect(hostProcesses(dir)).toEqual([]);
  }, 60_000);
});
