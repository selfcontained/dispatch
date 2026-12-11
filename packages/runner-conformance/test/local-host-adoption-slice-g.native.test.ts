import { EventEmitter } from "node:events";
/** Native adoption, process ownership, carrier restart and lifeline proofs. App delivery lives in server tests. */
import { execFileSync, spawn } from "node:child_process";
import {
  watch,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  applied,
  pathFromWire,
  sessionFromWire,
  type Req,
} from "@dispatch/runner-protocol/contract";
import { mainLocalHosts } from "./helpers/legacy-main-hosts-slice-f.js";
import {
  startTestLocalRunner,
  type TestLocalRunner,
} from "./helpers/native-local-runner-child.js";
import { HostClient } from "../../runner-client/src/host-client.js";
import { localHostChannel } from "../../runner-client/src/session/operations.js";
import type { DriverEvent } from "@dispatch/runner-protocol/host";
const entry = fileURLToPath(
  new URL("./fixtures/public-runner-entry.ts", import.meta.url)
);
const fake = fileURLToPath(
  new URL("../../../e2e/fixtures/fake-acp-agent.mjs", import.meta.url)
);
const changed = new EventEmitter();
const until = (check: () => boolean | Promise<boolean>, _ms?: number) =>
  new Promise<void>((resolve, reject) => {
    let running = false,
      pending = false;
    const watcher = watch(root, { recursive: true }, () => {
      void notify();
    });
    function cleanup() {
      watcher.close();
      changed.off("change", notify);
    }
    async function notify() {
      if (running) {
        pending = true;
        return;
      }
      running = true;
      try {
        if (await check()) {
          cleanup();
          resolve();
        }
      } catch (error) {
        cleanup();
        reject(error);
      } finally {
        running = false;
        if (pending) {
          pending = false;
          void notify();
        }
      }
    }
    changed.on("change", notify);
    void notify();
  });

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const hosts = (dir: string) =>
  execFileSync("/bin/ps", ["-axo", "pid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.trim().endsWith(`agent-host --state ${dir}`))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
let root: string;
let cwd: string;
let original: string | undefined;
const cleanup: Array<() => unknown | Promise<unknown>> = [];
beforeEach(() => {
  root = mkdtempSync("/tmp/native-adoption-g-");
  cwd = path.join(root, "cwd");
  mkdirSync(cwd);
  original = process.env.RUNNER_HOST_COMMAND;
  process.env.RUNNER_HOST_COMMAND = JSON.stringify([
    "bun",
    entry,
    "agent-host",
  ]);
});
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
  if (original === undefined) delete process.env.RUNNER_HOST_COMMAND;
  else process.env.RUNNER_HOST_COMMAND = original;
  rmSync(root, { recursive: true, force: true });
});
const request = (id: string): Req<"session.launch"> => ({
  session: sessionFromWire(id),
  launchId: `launch-${id}`,
  engine: "claude",
  model: null,
  effort: null,
  access: "full",
  resume: null,
  systemText: "Be brief.",
  firstText: null,
  overflowNotice: null,
  env: {},
  mcp: [{ name: "dispatch", local: { path: `/mcp/${id}` }, token: "tok" }],
  owner: null,
  directory: pathFromWire(cwd),
  programs: {
    claude: { path: "claude" },
    codex: null,
    adapter: { path: fake },
  },
  pathPrefix: [],
});
function child(backoffMs = 50) {
  const runner = startTestLocalRunner(root, { backoffMs });
  cleanup.push(() => runner.stop());
  return runner;
}
function stop(id: string) {
  cleanup.push(() =>
    mainLocalHosts(root).requestSession({
      kind: "stop",
      agentId: id,
      force: true,
    })
  );
}
async function client(runner: TestLocalRunner, id: string) {
  const events: DriverEvent[] = [];
  const peer = new HostClient({
    agentId: id,
    validSource: () => true,
    openSocket: () => localHostChannel(runner.session, id),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    fromSeq: () => 0,
    journalId: () => null,
    onEvent: ({ event }) => {
      events.push(event);
      changed.emit("change");
    },
    onWelcome() {},
    onGone() {},
  });
  await peer.connect(15000);
  cleanup.push(() => peer.close());
  return { peer, events };
}
it("adopts a legacy controller host without rewriting records, attaching only one host", async () => {
  const id = "agt_legacy",
    dir = path.join(root, id);
  const local = mainLocalHosts(root);
  await local.requestSession(
    {
      kind: "launch",
      agentId: id,
      launch: {
        agentId: id,
        engine: "claude",
        model: null,
        systemPrompt: "Be brief.",
        mcp: { name: "dispatch", url: "http://127.0.0.1:1/x", token: "tok" },
        resumeSessionId: null,
      } as never,
    },
    {
      cwd,
      env: {},
      pathPrefix: [],
      bins: { claudeBin: "claude", codexBin: null, adapter: { bin: fake } },
    }
  );
  stop(id);
  await until(
    () =>
      existsSync(path.join(dir, "host.pid")) &&
      /^[1-9][0-9]*$/.test(
        readFileSync(path.join(dir, "host.pid"), "utf8").trim()
      )
  );
  const pid = Number(readFileSync(path.join(dir, "host.pid"), "utf8"));
  const ownership = readFileSync(path.join(dir, "ownership"), "utf8");
  const runner = child();
  await runner.ready();
  expect(
    (await runner.session.call("session.list", { owner: null })).sessions.map(
      (s) => s.session
    )
  ).toContain(id);
  expect(
    await runner.session.call("session.alive", { session: sessionFromWire(id) })
  ).toEqual({ state: "live" });
  const { peer, events } = await client(runner, id);
  await peer.prompt("adopt", "after adoption");
  await until(() =>
    events.some((e) => e.type === "turn" && e.state === "settled")
  );
  expect(hosts(dir)).toEqual([pid]);
  expect(readFileSync(path.join(dir, "ownership"), "utf8")).toBe(ownership);
  expect(readFileSync(path.join(dir, "host.pid"), "utf8").trim()).toBe(
    String(pid)
  );
});
it.each([0])(
  "keeps one host and its records across a %ims carrier outage",
  async (backoffMs) => {
    const id = "agt_restart",
      dir = path.join(root, id);
    const runner = child(backoffMs);
    await runner.ready();
    applied(await runner.session.call("session.launch", request(id)));
    stop(id);
    const pid = hosts(dir)[0]!;
    const ownership = readFileSync(path.join(dir, "ownership"), "utf8");
    const first = runner.pids[0]!;
    process.kill(first, "SIGKILL");
    await until(() => !alive(first));
    expect(alive(pid)).toBe(true);
    await runner.ready(1);
    expect(runner.pids).toHaveLength(2);
    expect(hosts(dir)).toEqual([pid]);
    expect(readFileSync(path.join(dir, "ownership"), "utf8")).toBe(ownership);
    const { peer, events } = await client(runner, id);
    await peer.prompt("after-restart", "while down");
    await until(() =>
      events.some((e) => e.type === "turn" && e.state === "settled")
    );
    expect(
      events.filter(
        (e) =>
          e.type === "turn" && e.state === "started" && e.text === "while down"
      )
    ).toHaveLength(1);
  },
  90000
);
it("reports a stale pid, refuses attachment and sweeps records without signalling a foreign process", async () => {
  const id = "agt_stale",
    dir = path.join(root, id);
  mkdirSync(dir);
  const foreign = spawn("sleep", ["300"], { stdio: "ignore" });
  cleanup.push(() => foreign.kill("SIGKILL"));
  await until(() => !!foreign.pid);
  writeFileSync(path.join(dir, "host.pid"), `${foreign.pid}\n`);
  writeFileSync(
    path.join(dir, "ownership"),
    "RUNNER_OWNED_00000000000000000000000000000000=1"
  );
  const runner = child();
  await runner.ready();
  expect(
    await runner.session.call("session.alive", { session: sessionFromWire(id) })
  ).toEqual({ state: "stale" });
  expect(
    (await runner.session.call("session.list", { owner: null })).sessions.find(
      (row) => row.session === sessionFromWire(id)
    )
  ).toMatchObject({ state: "stale" });
  await expect(localHostChannel(runner.session, id)).rejects.toBeDefined();
  await runner.session.call("session.stop", {
    session: sessionFromWire(id),
    force: true,
  });
  expect(alive(foreign.pid!)).toBe(true);
  expect(existsSync(path.join(dir, "host.pid"))).toBe(false);
  expect(existsSync(path.join(dir, "ownership"))).toBe(false);
}, 30000);
it("exits on its controller lifeline while the host survives for the next controller", async () => {
  const id = "agt_lifeline",
    dir = path.join(root, id),
    script = path.join(root, "controller.ts");
  writeFileSync(
    script,
    `import {startTestLocalRunner} from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL("./helpers/native-local-runner-child.ts", import.meta.url))).href)};const runner=startTestLocalRunner(${JSON.stringify(root)});await runner.ready();await runner.session.call("session.launch",${JSON.stringify(request(id))});console.log(JSON.stringify({child:runner.pids[0]}));setInterval(()=>{},1e9);`
  );
  const controller = spawn("bun", [script], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env },
  });
  cleanup.push(() => controller.kill("SIGKILL"));
  const { child: first } = await new Promise<{ child: number }>(
    (resolve, reject) => {
      let data = "";
      controller.stdout!.on("data", (chunk) => {
        data += chunk;
        if (data.includes("\n")) resolve(JSON.parse(data.split("\n")[0]!));
      });
      controller.once("exit", () =>
        reject(new Error("Controller exited early"))
      );
    }
  );
  stop(id);
  const pid = hosts(dir)[0]!;
  expect(pid).toBeGreaterThan(0);
  controller.kill("SIGKILL");
  await until(() => !alive(first), 5000);
  expect(alive(pid)).toBe(true);
  const runner = child();
  await runner.ready();
  const { peer, events } = await client(runner, id);
  await peer.prompt("next", "next app");
  await until(() =>
    events.some((e) => e.type === "turn" && e.state === "settled")
  );
  expect(hosts(dir)).toEqual([pid]);
}, 60000);
