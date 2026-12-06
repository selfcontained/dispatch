/** App recovery policy and queued delivery over the public lifecycle.
 * Native legacy launch, PID ownership, SIGKILL and lifeline proofs live in
 * runner-conformance/test/local-host-adoption-slice-g.test.ts. */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { type DriverEvent } from "@dispatch/runner-protocol/host";
import { createAcpRuntime } from "./helpers/acp-runtime.js";
import { publicHostFixture } from "./helpers/public-host-fixture.js";
import type { AgentRuntime, RuntimeLaunch } from "../src/agents/runtime.js";
import { createRunnerLifecycle } from "../src/runners/host.js";
import { loadRunnerDirectory } from "./helpers/runner-host-public.js";
import { SEEDED_RUNNER_IDENTITIES } from "./setup-runner-identity.js";
import { createUpdateRecoveryRuntime } from "../src/server/update-recovery-runtime.js";
import {
  publicSessionRunnerFor,
  stopPublicSessionRunners,
} from "./helpers/public-session-runner.js";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import { startPublicSessionRunner } from "./helpers/public-session-runner.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const mainTs = path.resolve(here, "../src/main.ts");
const fakeAgent = path.join(repoRoot, "e2e/fixtures/fake-acp-agent.mjs");

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  trace: () => {},
  child: () => logger,
  level: "silent",
} as unknown as Parameters<typeof createAcpRuntime>[0]["logger"];

type Seen = { agentId: string; event: DriverEvent; seq: number };

const until = async (
  check: () => boolean | Promise<boolean>,
  waitingFor: string,
  diagnostics?: () => unknown | Promise<unknown>,
  ms = 15_000
) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      const details = diagnostics
        ? `\n${JSON.stringify(await diagnostics(), null, 2)}`
        : "";
      throw new Error(`timed out waiting for ${waitingFor}${details}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

let stateRoot: string;
let cwd: string;
const cleanups: Array<() => void | Promise<void>> = [];

beforeAll(() => {
  stateRoot = mkdtempSync("/tmp/dispatch-adopt-");
  cwd = mkdtempSync(path.join(os.tmpdir(), "adopt-cwd-"));
  process.env.RUNNER_HOST_COMMAND = JSON.stringify([
    process.execPath.includes("bun") ? process.execPath : "bun",
    mainTs,
    "agent-host",
  ]);
});

afterEach(async () => {
  for (const run of cleanups.splice(0).reverse()) await run();
  await stopPublicSessionRunners();
});

afterAll(() => {
  delete process.env.RUNNER_HOST_COMMAND;
  rmSync(stateRoot, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

function launchFor(agentId: string): RuntimeLaunch {
  return {
    agentId,
    cwd,
    engine: "claude",
    model: null,
    bins: { claudeBin: "claude", codexBin: null },
    systemPrompt: "Be brief.",
    mcp: {
      name: "dispatch",
      url: "http://127.0.0.1:1/api/mcp/agt_1",
      token: "tok",
    },
    env: {},
    pathPrefix: [],
    resumeSessionId: null,
  };
}

/** Launch through the public host fixture before attaching an app client. */
async function launchInApp(agentId: string) {
  const local = publicHostFixture(stateRoot);
  const { bins, cwd: dir, env, pathPrefix, ...launch } = launchFor(agentId);
  await local.requestSession(
    { kind: "launch", agentId, launch: { ...launch, agentId } as never },
    {
      cwd: dir,
      env,
      pathPrefix,
      bins: { ...bins, adapter: { bin: fakeAgent } },
    }
  );
  cleanups.push(async () => {
    await local.requestSession({ kind: "stop", agentId, force: true });
  });
}

async function removeRunnerRegistrations() {
  const original = SEEDED_RUNNER_IDENTITIES;
  cleanups.push(async () => {
    await loadRunnerDirectory({
      query: async () => ({
        rows: original.runners.map((row) => ({
          id: row.id,
          name: row.name,
          built_in: row.builtIn,
          revoked_at: row.revoked ? new Date() : null,
          default_runner_id: original.defaultRunnerId,
        })),
      }),
    } as never);
  });
  await loadRunnerDirectory({ query: async () => ({ rows: [] }) } as never);
}

function runtimeWith(
  child: () =>
    | ReturnType<typeof startPublicSessionRunner>["session"]
    | undefined
) {
  const seen: Seen[] = [];
  const runtime: AgentRuntime = createAcpRuntime({
    config: {
      agentStateRoot: stateRoot,
      agentRuntime: "acp",
      acpAdapter: { bin: fakeAgent },
      dispatchBinDir: path.join(repoRoot, "bin"),
    },
    logger,
    hostSeq: async () => ({ seq: 0, journalId: null }),
    syncJournal: async () => {},
    localRunner: child,
  });
  runtime.onEvent((agentId, event, seq) => {
    seen.push({ agentId, event, seq });
  });
  return { runtime, seen };
}

function echoed(seen: Seen[], agentId: string, text: string) {
  return seen.filter(
    ({ agentId: id, event }) =>
      id === agentId &&
      event.type === "message_chunk" &&
      event.stream === "assistant" &&
      event.part.type === "text" &&
      event.part.text.includes(text)
  ).length;
}

function child() {
  const runner = publicSessionRunnerFor(stateRoot);
  return runner;
}

describe("local hosts tracked by the runner child", () => {
  it("blocks recovery for a live native host without a runner row, preserving the writer", async () => {
    const agentId = "agt_orphan_writer";
    await launchInApp(agentId);
    await removeRunnerRegistrations();
    const log = { info: vi.fn(), warn: vi.fn() };
    const lifecycle = createRunnerLifecycle({
      pool: {} as never,
      stateRoot,
      filesRoot: cwd,
      build: { version: "1.0.0", revision: null },
      log,
      databaseReady: async () => {},
    });
    lifecycle.start({ frozen: false, onReady() {} });
    expect(lifecycle.connection()).toBeUndefined();
    expect(await lifecycle.writers.activity()).toBe("unavailable");
    await expect(lifecycle.writers.freeze()).rejects.toThrow(agentId);
    await expect(lifecycle.writers.frozenSessions()).rejects.toThrow(agentId);
    expect(log.warn).toHaveBeenCalledWith(
      {
        err: expect.objectContaining({
          message: expect.stringContaining(agentId),
        }),
      },
      "Cannot establish runner writer inventory"
    );
    const stopWriters = vi.fn();
    const recovery = createUpdateRecoveryRuntime({
      pool: { query: async () => ({ rows: [{ count: 0 }] }) } as never,
      agentManager: {
        listAgents: async () => [],
        recoveryHostActivity: async () => ({ busy: [], unattached: [] }),
      } as never,
      streamService: { inFlightDeliveryCount: 0 },
      releaseRuntime: { hasActiveCreateJob: () => false },
      config: { port: 12345, filesRoot: cwd, agentStateRoot: stateRoot },
      serverDir: cwd,
      version: "1.0.0",
      log: logger,
      stopWriters,
      shutdown: async () => {},
      runnerWriters: () => lifecycle.writers,
      env: {
        DISPATCH_RECOVERY_PROBATION_FILE: path.join(cwd, "probation.json"),
      },
    });
    expect(
      await recovery.maintenance.fence({
        transactionId: "3f0e1c52-4d4b-4b7e-9b61-5a7f8a2f0c11",
      })
    ).toMatchObject({
      ok: false,
      status: 409,
      code: "BUSY",
      reasons: [{ kind: "local-runner", detail: "unavailable" }],
    });
    expect(stopWriters).not.toHaveBeenCalled();
  }, 60_000);

  it("permits an empty native inventory without a built-in registration", async () => {
    await removeRunnerRegistrations();
    const emptyRoot = mkdtempSync("/tmp/dispatch-no-native-");
    cleanups.push(() => rmSync(emptyRoot, { recursive: true, force: true }));
    const lifecycle = createRunnerLifecycle({
      pool: {} as never,
      stateRoot: emptyRoot,
      filesRoot: cwd,
      build: { version: "1.0.0", revision: null },
      log: { info() {}, warn() {} },
      databaseReady: async () => {},
    });
    expect(await lifecycle.writers.activity()).toBe("idle");
    await expect(lifecycle.writers.freeze()).resolves.toBeUndefined();
    expect(await lifecycle.writers.frozenSessions()).toBe(0);
  });

  it("attaches a host through the public lifecycle and formats its log tail", async () => {
    const agentId = "agt_adopt_live";
    await launchInApp(agentId);

    const runner = child();
    await runner.ready();
    const { runtime, seen } = runtimeWith(() => runner.session);
    expect(await runtime.listHosted()).toContain(agentId);
    expect(await runtime.isAlive(agentId)).toBe(true);
    expect(await runtime.attach(agentId)).toBe(true);
    await runtime.prompt(agentId, "after adoption").settled;
    await until(
      () => echoed(seen, agentId, "after adoption") > 0,
      "adopted host to echo after adoption"
    );

    // The log tail reads through the child in main's wording.
    const log = (
      await runner.session.call("session.logs", {
        session: sessionFromWire(agentId),
        lines: 20,
      } as never)
    ).text.trim();
    const tail = log.split("\n").slice(-20).join("\n");
    expect(await runtime.readLogTail(agentId)).toBe(
      tail ? `\n\nHost log (last 20 lines):\n${tail}` : ""
    );
  }, 60_000);

  it("queues input across a public lifecycle replacement and delivers it once", async () => {
    const agentId = "agt_child_killed";
    let runner = startPublicSessionRunner(stateRoot);
    cleanups.push(() => runner.stop());
    await runner.ready();
    let connected = true;
    const { runtime, seen } = runtimeWith(() =>
      connected ? runner.session : undefined
    );
    await runtime.launch(launchFor(agentId));
    cleanups.push(() => runtime.stop(agentId, true));
    await runtime.prompt(agentId, "before kill").settled;

    const killedAt = Date.now();
    await runner.stop();
    connected = false;
    const queued = runtime.prompt(agentId, "while down");
    let accepted = false;
    void queued.accepted.then(() => (accepted = true));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    runner = startPublicSessionRunner(stateRoot);
    await runner.ready();
    connected = true;
    const back = Date.now();
    await queued.settled;
    await until(
      () => echoed(seen, agentId, "while down") > 0,
      "queued input to echo after runner replacement"
    );
    const delivered = Date.now();
    expect(accepted).toBe(true);
    // The prompt reached the engine exactly once.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(
      seen.filter(
        ({ agentId: id, event }) =>
          id === agentId &&
          event.type === "turn" &&
          event.state === "started" &&
          event.text === "while down"
      )
    ).toHaveLength(1);
    console.info(
      `public lifecycle replacement → ready ${back - killedAt} ms, queued prompt delivered ${delivered - back} ms later`
    );
  }, 60_000);

  it("child down past the 25 s bound: the agent is not recorded as exited, its prompt is kept", async () => {
    const agentId = "agt_child_down";
    // Keep the app disconnected beyond its former 25 s bound.
    let runner = startPublicSessionRunner(stateRoot);
    cleanups.push(() => runner.stop());
    await runner.ready();
    let connected = true;
    const { runtime, seen } = runtimeWith(() =>
      connected ? runner.session : undefined
    );
    await runtime.launch(launchFor(agentId));
    cleanups.push(() => runtime.stop(agentId, true));

    const killedAt = Date.now();
    await runner.stop();
    connected = false;
    const queued = runtime.prompt(agentId, "kept across the outage");
    await new Promise((resolve) => setTimeout(resolve, 32000));
    runner = startPublicSessionRunner(stateRoot);
    await runner.ready();
    connected = true;
    const down = Date.now() - killedAt;
    await queued.accepted;
    await queued.settled;
    await until(
      () => echoed(seen, agentId, "kept across the outage") > 0,
      "queued input to echo after the long outage"
    );
    expect(down).toBeGreaterThan(30_000);
    expect(seen.some(({ event }) => event.type === "exit")).toBe(false);
    console.info(`child down ${down} ms; no exit recorded; prompt delivered`);
  }, 90_000);

  it("excludes a stale session from hosted inventory and refuses attachment", async () => {
    const agentId = "agt_stale_pid";
    const session = {
      call: vi.fn(async (op: string) => {
        if (op === "session.list")
          return { sessions: [{ session: agentId, state: "stale" }] };
        if (op === "session.alive") return { state: "stale" };
        throw new Error(`Unexpected stale session operation ${op}`);
      }),
      openStream: vi.fn(async () => {
        throw new Error("Stale hosts must not be attached");
      }),
    };
    const { runtime } = runtimeWith(() => session as never);
    expect(await runtime.listHosted()).not.toContain(agentId);
    expect(await runtime.isAlive(agentId)).toBe(false);
    expect(await runtime.attach(agentId)).toBe(false);
    expect(session.openStream).not.toHaveBeenCalled();
  });

  it("a replacement public lifecycle adopts hosts left by the previous app and delivers input", async () => {
    const agentId = "agt_app_killed";
    let runner = startPublicSessionRunner(stateRoot);
    await runner.ready();
    let runtime = runtimeWith(() => runner.session).runtime;
    await runtime.launch(launchFor(agentId));
    await runtime.prompt(agentId, "first app").settled;
    await runner.stop();
    runner = startPublicSessionRunner(stateRoot);
    cleanups.push(() => runner.stop());
    await runner.ready();
    const next = runtimeWith(() => runner.session);
    runtime = next.runtime;
    cleanups.push(() => runtime.stop(agentId, true));
    const hosted = await runtime.listHosted();
    expect(hosted).toContain(agentId);
    const attached = await runtime.attach(agentId);
    expect(attached).toBe(true);
    const delivery = runtime.prompt(agentId, "next app");
    let acceptance = "pending";
    let deliveryError: string | undefined;
    void delivery.accepted.then(
      () => {
        acceptance = "accepted";
      },
      (error: unknown) => {
        acceptance = "rejected";
        deliveryError = String(error);
      }
    );
    await delivery.settled;
    await until(
      () => echoed(next.seen, agentId, "next app") > 0,
      "replacement app to receive the next app echo",
      async () => {
        const status = {
          agentId,
          adopted: hosted.includes(agentId),
          attached,
          acceptance,
          settled: true,
          deliveryError,
          queued: runtime.isBusy(agentId) && !runtime.hasOpenTurn(agentId),
          busy: runtime.isBusy(agentId),
          openTurn: runtime.hasOpenTurn(agentId),
          runnerConnection: {
            state: runner.session.connection.state,
            epoch: runner.session.connection.epoch,
          },
          lastEvents: next.seen
            .filter((event) => event.agentId === agentId)
            .slice(-12),
        };
        // Failure-only probes are bounded and never reconnect a stopped runner.
        const options = {
          wait: false,
          signal: AbortSignal.timeout(500),
          timeoutMs: 500,
        };
        const [runnerHealth, hostAlive] = await Promise.allSettled([
          runner.session.call("runner.health", {}, options),
          runner.session.call(
            "session.alive",
            { session: sessionFromWire(agentId) },
            options
          ),
        ]);
        const probe = (result: PromiseSettledResult<unknown>) =>
          result.status === "fulfilled"
            ? result.value
            : { error: String(result.reason) };
        return {
          ...status,
          runnerHealth: probe(runnerHealth),
          hostAlive: probe(hostAlive),
        };
      }
    );
  }, 60000);
});
