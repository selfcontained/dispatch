import {
  runnerIdFromWire,
  sessionFromWire,
  CONTRACT_VERSION,
  runnerContractMode,
} from "@dispatch/runner-protocol/contract";
import { createHostSessionClient } from "../../runner-host/src/runners/session-client.js";
import { RunnerUpdateHolds as FixtureHolds } from "../../runner-host/src/agents/remote/update-hold.js";
const createTestRunnerHolds = (
  options: ConstructorParameters<typeof FixtureHolds>[0]
) => new FixtureHolds(options);
/**
 * An update world without systemd: the real service, holds, coordinator, ACP
 * session client and runner update agent, with a scripted agent port, updater and hosts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import type { UpdateStatusFrame } from "@dispatch/runner-protocol";
type FastifyBaseLogger = NonNullable<
  import("@dispatch/runner-host").RunnerHostPorts["updates"]
>["logger"] &
  import("@dispatch/runner-protocol/host").DriverLogger;
import { vi } from "vitest";

import {
  type ClientMessage,
  type HostMessage,
} from "@dispatch/runner-protocol/host";
import {
  encodeMessage,
  ndjsonDecoder,
} from "../../runner-client/src/host-framing.js";
import { enrolledUpdates } from "../../runner/src/workload/agents/remote/update-operations.js";
import { serveOperationSocket } from "../../runner/src/local/socket-server.js";
import { frameWriter } from "../../runner-client/src/v1/node.js";
import { RemoteRunnerService } from "../../runner-host/src/runners/enrolled/service.js";
import { RunnerUnavailable } from "@dispatch/runner-host";
import { UpdateAdmission } from "../../runner/src/workload/agents/remote/update-admission.js";
import {
  createRunnerUpdateAgent,
  type HandoffInventory,
  type RunnerUpdater,
  type StageReport,
} from "../../runner/src/workload/agents/remote/update-agent.js";
import {
  RunnerUpdateCoordinator,
  type RunnerUpdateRecord,
} from "../../runner-host/src/agents/remote/update-coordinator.js";
import {
  type RunnerUpdateHolds,
  type RunnerHoldState,
} from "../../runner-host/src/agents/remote/update-hold.js";
import type { TrialRecord } from "../../runner/src/workload/agents/remote/update-trial.js";
import { identity, memoryStore, target } from "./runner-update-fixtures.js";

export const RUNNER = "rnr_one";
export const AGENT = "agt_retained";
export const INSTANCE = "00000000-0000-4000-8000-000000000001";
export const build = { version: target.version, revision: target.revision };

function socketPair(): [Duplex, Duplex] {
  let a!: Duplex;
  let b!: Duplex;
  const side = (other: () => Duplex) =>
    Object.assign(
      new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          if (!other().destroyed) other().push(chunk);
          done();
        },
        destroy(error, done) {
          queueMicrotask(() => other().destroy());
          done(error);
        },
      }),
      { setKeepAlive() {} }
    );
  a = side(() => b);
  b = side(() => a);
  return [a, b];
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

export const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as FastifyBaseLogger;

export async function updateWorld(
  options: {
    agents?: number;
    automaticUpdates?: boolean;
    contract?: number;
    identity?: typeof identity;
    build?: { version: string; revision: string | null };
  } = {}
) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "dr-coordinator-"));
  let now = 1_800_000_000_000;
  let controllerBuild = options.build ?? build;
  const saved = {
    records: [] as RunnerUpdateRecord[],
    holds: { holds: [], resuming: [] } as RunnerHoldState,
    fail: null as null | ((records: RunnerUpdateRecord[]) => boolean),
  };
  const artifacts = {
    updateEnabled: true,
    downloadsUnverifiable: vi.fn(() => false),
    recheckDownloads: vi.fn(async () => {}),
    getUpdate: vi.fn(async (arch: "x64" | "arm64") => ({
      manifest: {
        version: controllerBuild.version,
        os: "linux" as const,
        arch,
        // A different build has different bytes.
        sha256:
          controllerBuild.version === target.version
            ? target.sha256
            : "e".repeat(64),
      },
    })),
  };

  /** What an attach gets back from the retained hosts. */
  const hosts = {
    reply: "ready" as "ready" | "socket" | "no-replay" | "gone",
    instance: INSTANCE,
    attaches: 0,
    work: [] as string[],
    observed: 0,
    working: 0,
    proofToHost: [] as string[],
    proofFromHost: [] as string[],
  };

  // --- The runner, surviving restarts of either side ---
  const runner = {
    identity: options.identity ?? identity,
    fence: memoryStore(),
    trial: null as TrialRecord | null,
    suppressed: new Set<string>(),
    report: null as StageReport | null,
    inventory: null as HandoffInventory | null,
    staging: Promise.resolve() as Promise<void>,
    previous: options.identity ?? identity,
    capable: true,
    contract: options.contract ?? CONTRACT_VERSION,
    fenceUnreadable: false,
    /** Everything Dispatch sent, across connections. */
    frames: [] as any[],
    statuses: [] as UpdateStatusFrame[],
    decisions: [] as string[],
  };
  const retained = () =>
    Array.from({ length: options.agents ?? 1 }, () => ({
      sessionId: AGENT,
      instanceId: INSTANCE,
      build: { version: identity.version, revision: identity.revision },
    }));
  const updater: RunnerUpdater = {
    canActivate: true,
    async stage(offered) {
      await runner.staging;
      return (
        runner.report ?? {
          outcome: "staged",
          compatibility: {
            version: offered.version,
            revision: offered.revision,
            handoff: { reads: [1, 2], writes: 2 },
          },
        }
      );
    },
    suppressed: async ({ sha256 }) => runner.suppressed.has(sha256),
    async activate(fence) {
      runner.trial ??= {
        fence,
        previous: { ...runner.previous },
        deadline: now + 240_000,
        phase: "prepared",
      };
    },
    async confirm() {
      runner.decisions.push("confirm");
      await api.endTrial("confirmed");
    },
    async cancelTrial(_fence, reason) {
      runner.decisions.push(reason);
      await api.rollBack(
        reason === "trial_failed" ? "reattach_failed" : "cancelled"
      );
      return true;
    },
    durable: {
      read: async () => runner.trial,
      fenceCleared: async () => runner.fence.record === null,
      async signal(_fence, signal) {
        if (signal.kind !== "reject") return;
        runner.decisions.push(signal.reason);
        await api.rollBack(signal.reason);
      },
    },
  };
  let supervisor!: ReturnType<typeof createRunnerUpdateAgent>;
  let admission!: UpdateAdmission;
  let link: { socket: Duplex; send(frame: unknown): void } | undefined;

  async function boot() {
    const store = runner.fenceUnreadable
      ? {
          ...runner.fence,
          read: async () => {
            throw new Error("unreadable");
          },
          clear: async () => {
            runner.fenceUnreadable = false;
          },
        }
      : runner.fence;
    admission = await UpdateAdmission.load(store, {
      log: () => {},
      terminalGraceMs: 1,
    });
    supervisor = createRunnerUpdateAgent({
      identity: runner.identity,
      admission,
      updater,
      log: () => {},
      inspect: async () =>
        runner.inventory ?? {
          retained: retained(),
          requiresQuiescence: false,
          live: options.agents ?? 1,
        },
    });
  }

  const drain = {
    hosts: new Map<string, "busy" | "unattached" | "idle">(),
    stopped: [] as string[],
    resumed: [] as Array<{ id: string; revision: string }>,
    recovery: Promise.resolve(),
  };

  // --- The controller, rebuilt on restart ---
  function controller() {
    const service = new RemoteRunnerService();
    const internals = service as any;
    const registration = {
      id: RUNNER,
      fingerprint: "fp",
      automaticUpdates: options.automaticUpdates,
    };
    internals.enrolled.set("fp", registration);
    if (options.contract !== undefined)
      internals.enrollment = {
        registry: {
          ownsSessions: async (runnerId: string, sessions: string[]) =>
            runnerId === RUNNER &&
            sessions.every((session) => session === AGENT),
          seen: async () => {},
          recordHealth: async () => {},
        },
      };

    const holds = createTestRunnerHolds({
      store: {
        read: async () => structuredClone(saved.holds),
        write: async (state) => void (saved.holds = structuredClone(state)),
      },
      logger,
      now: () => now,
    });
    const channels = new Set<Duplex>();
    service.onConnectionChange(() => {
      for (const channel of channels) channel.destroy();
      channels.clear();
    });
    let attachedEpoch: number | undefined;
    function openRetainedHost() {
      if (hosts.reply === "gone") throw new RunnerUnavailable("gone");
      hosts.attaches++;
      const [ours, theirs] = socketPair();
      channels.add(ours);
      const decode = ndjsonDecoder<ClientMessage>();
      theirs.on("data", (chunk) => {
        for (const message of decode(chunk)) {
          if (message.type !== "hello") {
            if (message.type !== "ping") hosts.work.push(message.type);
            continue;
          }
          if (hosts.reply === "socket") continue;
          hosts.proofToHost.push(encodeMessage(message));
          const welcome = {
            session: {
              eventsVersion: 1,
              adapter: null,
              engineProtocol: null,
            },
            commands: [],
            settings: [],
            type: "welcome",
            sessionProtocolVersion: 2,
            replayCompleteSupported: true,
            agentId: AGENT,
            engine: "claude",
            sessionId: "session",
            resumed: true,
            running: true,
            turn: null,
            journalSeq: 0,
            journalId: "journal",
            hostInstanceId: hosts.instance,
          } satisfies HostMessage;
          hosts.proofFromHost.push(encodeMessage(welcome));
          theirs.write(encodeMessage(welcome));
          if (hosts.reply === "ready") {
            const replay = encodeMessage({ type: "replay_complete" });
            hosts.proofFromHost.push(replay);
            theirs.write(replay);
          }
        }
      });
      return ours;
    }
    const client = createHostSessionClient({
      agentId: AGENT,
      logger,
      fromSeq: () => 0,
      journalId: () => null,
      openSocket: async () => {
        attachedEpoch = service.connectionEpoch(RUNNER);
        if (options.contract !== undefined) {
          await service.call(RUNNER, "session.alive", {
            session: sessionFromWire(AGENT),
          });
          return (
            await service.openStream(RUNNER, "session.attach", {
              session: sessionFromWire(AGENT),
            })
          ).channel;
        }
        return openRetainedHost();
      },
      onEvent() {},
      onWelcome() {},
      onGone() {},
    });
    const runtime = { close: () => client.close() };
    const agents = {
      isRunnerSessionAttached: (
        runnerId: string,
        session: { sessionId: string; instanceId: string },
        epoch: number
      ) =>
        runnerId === RUNNER &&
        session.sessionId === AGENT &&
        attachedEpoch === epoch &&
        client.isReady() &&
        client.welcome?.hostInstanceId === session.instanceId,
      attachRunnerSession: vi.fn(async (runnerId: string, agentId: string) => {
        if (runnerId === RUNNER && agentId === AGENT)
          await client.attach(5_000);
      }),
      runnerHostRecycleProgress: vi.fn(
        () =>
          null as null | { oldBuild: number; recycled: number; waiting: number }
      ),
      settleRunnerHostRecycling: vi.fn(async () => {}),
      startRunnerHostRecycling: vi.fn(),
      runnerDrainHosts: vi.fn(async () =>
        [...drain.hosts].map(([id, state]) => ({
          id,
          host:
            state === "unattached"
              ? undefined
              : {
                  agentId: id,
                  attachedEpoch: service.connectionEpoch(RUNNER),
                  build: runner.identity,
                  instanceId: INSTANCE,
                  quiesceSupported: true,
                },
        }))
      ),
      stopRunnerHostForDrain: vi.fn(
        async (_runner, host, _epoch, _mayStop, record) => {
          const id = host.agentId as string;
          if (drain.hosts.get(id) !== "idle") return;
          await record({ id, updatedAt: "2026-11-21 12:00:00+00" });
          drain.stopped.push(id);
          drain.hosts.delete(id);
          runner.inventory = {
            retained: [],
            requiresQuiescence: true,
            live: drain.hosts.size,
          };
        }
      ),
      abandonRunnerResume: async () => {
        throw new Error("Unexpected abandon in drain fixture");
      },
      runnerForce: {
        hold: () => {
          throw new Error("Unexpected force port hold");
        },
        release: () => {
          throw new Error("Unexpected force port release");
        },
        snapshot: () => {
          throw new Error("Unexpected force port snapshot");
        },
        interrupt: () => {
          throw new Error("Unexpected force port interrupt");
        },
        prepareStop: () => {
          throw new Error("Unexpected force port prepareStop");
        },
        stop: () => {
          throw new Error("Unexpected force port stop");
        },
        continue: () => {
          throw new Error("Unexpected force port continue");
        },
      },
      resumeRunnerDrainHost: vi.fn(async (_runner, _attempt, { id }) => {
        await drain.recovery;
        drain.resumed.push({ id, revision: runner.identity.revision });
        // These fixture resumes carry no retained turns.
        return false;
      }),
      setRunnerDrainReceipt: vi.fn(),
      endedRunnerResumes: vi.fn(async (): Promise<string[]> => []),
      onRunnerResumeEnded: () => () => {},
      stopRunnerHostRecycling: vi.fn(),
    };
    const coordinator = new RunnerUpdateCoordinator({
      service,
      holds,
      agents,
      artifacts: () => artifacts as never,
      build: controllerBuild,
      logger,
      now: () => now,
      store: {
        read: async () => structuredClone(saved.records),
        async write(records) {
          if (saved.fail?.(records)) throw new Error("disk full");
          saved.records = structuredClone(records);
        },
      },
    });
    return {
      service,
      internals,
      holds,
      runtime,
      agents,
      coordinator,
      openRetainedHost,
    };
  }

  let current = controller();

  const api = {
    runner,
    drain,
    hosts,
    saved,
    artifacts,
    get service() {
      return current.service;
    },
    get coordinator() {
      return current.coordinator;
    },
    get holds() {
      return current.holds;
    },
    get agents() {
      return current.agents;
    },
    get admission() {
      return admission;
    },
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
    flush,
    async start() {
      await current.holds.load();
      await current.coordinator.load();
      current.holds.start();
      await current.coordinator.start();
      await flush();
    },
    async connect() {
      if (!supervisor) await boot();
      link?.socket.destroy();
      const [server, client] = socketPair();
      const { internals } = current;
      internals.attachPeer(server, {
        key: RUNNER,
        registrationId: RUNNER,
        mode: runnerContractMode(runner.contract),
        approved: () => internals.enrolled.has("fp"),
        allows: () => true,
      });
      const send = frameWriter<unknown>(client);
      const safeSend = (frame: unknown) => {
        if (!client.destroyed) send(frame);
      };
      const pending: UpdateStatusFrame[] = [];
      let described = false;
      const updates = enrolledUpdates(
        {
          ...supervisor,
          connect(observe) {
            const link = supervisor.connect(observe);
            return {
              ...link,
              receive: (frame) => {
                runner.frames.push(frame);
                return link.receive(frame);
              },
            };
          },
        },
        (frame) => {
          runner.statuses.push(frame);
          if (described) safeSend(frame);
          else pending.push(frame);
        }
      );
      client.once("close", () => updates.close());
      link = { socket: client, send: safeSend };
      serveOperationSocket(
        client,
        { kind: "enrolled" },
        {
          calls: {
            ...(runner.capable && updates.calls),
            "session.alive": () => {
              hosts.observed++;
              return { state: "live" };
            },
            "engine.list": () => ({ entries: [] }),
            "runner.health": () => ({
              version: runner.identity.version,
              sessions: options.agents ?? 1,
              working: hosts.working,
              cpuPercent: null,
              memoryUsed: 0,
              memoryTotal: 0,
            }),
            "runner.describe": () => {
              const advert = runner.capable && supervisor.advert();
              setImmediate(() => {
                described = true;
                for (const frame of pending.splice(0)) safeSend(frame);
              });
              return {
                runnerId: runnerIdFromWire(RUNNER),
                displayName: RUNNER,
                build: {
                  version: runner.identity.version,
                  revision: runner.identity.revision,
                },
                protocol: 1,
                engines: [],
                capabilities: advert ? { selfUpdate: advert } : {},
              };
            },
          },
          opens: {
            "session.attach": async () => ({
              info: {},
              channel: current.openRetainedHost(),
            }),
          },
        }
      );

      await flush();
      await flush();
    },
    async disconnect() {
      link?.socket.destroy();
      link = undefined;
      await flush();
      await flush();
    },
    /** A status the runner's agent would not send by itself. */
    inject(frame: Partial<UpdateStatusFrame> & { attemptId: string }) {
      link!.send({
        type: "update_status",
        phase: "deferred",
        installed: {
          version: runner.identity.version,
          revision: runner.identity.revision,
          sha256: runner.identity.sha256,
        },
        ...frame,
      });
    },
    async restartRunner() {
      await api.disconnect();
      await boot();
      await api.connect();
    },
    /** The updater swaps to the fenced candidate and starts its trial. */
    async swap(installed?: Partial<typeof identity>) {
      await api.until(() => runner.trial?.phase === "prepared");
      const { fence } = runner.trial!;
      runner.previous = { ...runner.identity };
      await api.disconnect();
      runner.contract = CONTRACT_VERSION;
      runner.identity = {
        ...runner.identity,
        version: fence.target.version,
        revision: fence.target.revision,
        sha256: fence.target.sha256,
        ...installed,
      };
      runner.trial = { ...runner.trial, phase: "trial" } as TrialRecord;
      await boot();
      await api.connect();
    },
    async endTrial(phase: TrialRecord["phase"], reason?: any) {
      runner.trial = {
        fence: runner.trial!.fence,
        phase,
        ...(reason && { reason }),
      } as TrialRecord;
      runner.fence.record = null;
    },
    async rollBack(reason: any) {
      const swapped = runner.identity.sha256 !== runner.previous.sha256;
      await api.disconnect();
      runner.identity = runner.previous;
      if (swapped) runner.suppressed.add(runner.trial!.fence.target.sha256);
      await api.endTrial(swapped ? "rolled_back" : "deferred", reason);
      await boot();
      await api.connect();
    },
    /** Dispatch stops and a new process loads the saved state. */
    async restartController(
      next: {
        build?: typeof controllerBuild;
        beforeStart?: () => Promise<void>;
      } = {}
    ) {
      current.runtime.close();
      current.coordinator.close();
      current.holds.close();
      await api.disconnect();
      controllerBuild = next.build ?? controllerBuild;
      current = controller();
      await next.beforeStart?.();
      await api.start();
    },
    revoke() {
      current.internals.enrolled.clear();
    },
    /** Tick until true, without moving the clock. */
    async until(check: () => unknown, timeoutMs = 8_000) {
      const deadline = Date.now() + timeoutMs;
      while (!check()) {
        if (Date.now() > deadline)
          throw new Error(
            `not reached: ${check}\nframes ${JSON.stringify(
              runner.frames.map((f) => f.type)
            )}\nstatuses ${JSON.stringify(
              runner.statuses.map((s) => [s.phase, s.reason])
            )}\nview ${JSON.stringify(current.coordinator.view(RUNNER))}`
          );
        await current.coordinator.tick();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    async settle(ms = 50) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        await current.coordinator.tick();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    sent(type: string) {
      return runner.frames.filter((frame) => frame.type === type);
    },
    phase() {
      return current.coordinator.view(RUNNER)?.attempt?.phase;
    },
    result() {
      return current.coordinator.view(RUNNER)?.result;
    },
    attempt() {
      return saved.records[0]?.attempt;
    },
    async close() {
      current.runtime.close();
      current.coordinator.close();
      current.holds.close();
      link?.socket.destroy();
      await flush();
      rmSync(directory, { recursive: true, force: true });
    },
  };
  return api;
}
