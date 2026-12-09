import type { UpcallHandler } from "@dispatch/runner-protocol/contract";
import {
  createLocalRunnerStatus,
  type LocalRunnerStatus,
} from "./local-status.js";
import { dirname } from "node:path";
import { runnerRuntimeDirectory } from "@dispatch/runner-utils/shared/process/runner-runtime";
import {
  type CallResult,
  type CallOptions,
  RunnerCallError,
  runnerIdToWire,
  type Req,
  type Res,
  type Runner,
  type RunnerDescription,
} from "@dispatch/runner-protocol/contract";
import { runnerIdentities } from "./identity.js";
import {
  localRunnerSettings,
  enrolledRunnerSettings,
} from "./settings-namespace.js";
import type {
  EngineScope,
  EngineHostCallName,
} from "@dispatch/runner-protocol/engine-management";

import { RUNNER_WIRE_VERSION } from "@dispatch/runner-protocol";
import {
  selfCommand,
  superviseRunner,
  type LaunchedRunner,
  type LauncherBinding,
} from "@dispatch/runner-client/launcher";
import { LocalRunnerSession } from "@dispatch/runner-client/session";
export { operationChannel } from "@dispatch/runner-client/session";
import { childProcessEnv } from "@dispatch/runner-utils/shared/process/child-environment";
import { LOCAL_RUNNER_ID } from "./placement.js";
import {
  createLocalCheckoutRunner as createLocalCheckoutClient,
  type CheckoutSession,
} from "@dispatch/runner-client/checkout";
export {
  recordedCheckoutDirectory,
  recordedDiffDirectory,
  type CheckoutSession,
} from "@dispatch/runner-client/checkout";

// Public file helpers enter through the same client boundary as session calls.
export {
  withSessionFileBlob,
  sessionFileBlob,
  sessionFileBytesBlob,
  takeSessionFileBytes,
  readSessionFileBlob,
  type SessionFileSource,
  type SessionFileBlob,
} from "./session-files.js";

/** Compose the Local child transport with controller metadata. */
export function createLocalCheckoutRunner(
  agent: CheckoutSession | undefined,
  description: RunnerDescription,
  child?: Runner
): Runner {
  return createLocalCheckoutClient({
    agent,
    description,
    child,
  });
}

/** The local runner child as its callers use it: a `Runner` with streams. */
export type LocalRunner = Omit<Runner, "call"> &
  Pick<LocalRunnerSession, "call" | "openStream">;

export {
  localHostChannel,
  openLocalSession,
  sessionHostStream,
  launchLocalSession,
  readLocalSession,
  requestLocalSession,
  type LocalSessionRunner,
} from "@dispatch/runner-client/session/operations";

export type LocalRunnerLog = {
  info(object: object, message: string): void;
  warn(object: object, message: string): void;
};

/**
 * The updater's view of the child. Every answer is fresh; anything the child
 * cannot confirm in time is an error, never a guess.
 */
export type LocalRunnerFence = {
  /** `idle`, or why the child cannot be counted idle (`unavailable` included). */
  activity(): Promise<"idle" | "unavailable" | "busy">;
  /** Freeze the child's writes; resolves only on the child's confirmation. */
  freeze(): Promise<void>;
  /** Release the fence; a child started later starts thawed. */
  thaw(): Promise<void>;
  /**
   * The frozen child's own session count, read now. Throws when the child is
   * not confirmed frozen or does not answer.
   */
  frozenSessions(): Promise<number>;
  frozenProof(): Promise<{ sessions: number; runtimeDirectory: string }>;
};

import type { EngineCalls, RunnerEngineCalls } from "./engine-calls.js";
export type {
  EngineCallName,
  EngineCalls,
  RunnerEngineCalls,
} from "./engine-calls.js";

/** Engines execute on the same child connection as every other runner operation. */
export function localEngineCalls(
  child: () => Runner | undefined
): RunnerEngineCalls {
  return {
    settings: localRunnerSettings,
    async call(op, input, options) {
      const runner = child();
      if (!runner)
        throw new RunnerCallError({
          code: "unavailable",
          message: "The runner is unavailable.",
        });
      return runner.call(op, input, { ...options, wait: false } as never);
    },
  };
}

/** The child as a `Runner`, while the app has one. */
export function localRunnerOf(process: LocalRunnerProcess | undefined) {
  return process?.runner;
}

export type LocalRunnerProcess = LocalRunnerFence & {
  readonly status: LocalRunnerStatus;
  readonly frozen: boolean;
  /** The child as a `Runner`: one connection, retried while unavailable. */
  runner: LocalRunnerSession;
  stop(graceMs?: number): Promise<void>;
};

const FENCE_ANSWER_MS = 10_000;
const IMPORT_ANSWER_MS = 60_000;
const READ_MS = 5_000;

/** The child as the fence sees it: the launcher's handle. */
type FenceChild = Pick<LaunchedRunner, "pid" | "fence"> & {
  ready: Pick<LaunchedRunner["ready"], "frozen" | "socket">;
};

/**
 * The fence over one supervised child. `wanted` is read at each (re)start so
 * a restarted child stays frozen; `ready` records each child that came up.
 * Reads go through the session without waiting: unavailable is an answer of
 * its own, never treated as idle or empty.
 */
export function createLocalRunnerFence(input: {
  runner: Pick<LocalRunnerSession, "call">;
  /** The child running now, or null while it is down. */
  current: () => FenceChild | null;
  frozen: boolean;
  log: LocalRunnerLog;
}): LocalRunnerFence & {
  readonly wanted: boolean;
  ready(child: FenceChild | null): void;
} {
  const { runner, current, log } = input;
  let frozen = input.frozen;
  // The running child that confirmed it is frozen, by `fence` or `ready`.
  let confirmed: FenceChild | null = null;
  const health = () =>
    runner.call(
      "runner.health",
      {},
      { wait: false, signal: AbortSignal.timeout(READ_MS) }
    );
  return {
    get wanted() {
      return frozen;
    },
    ready(child) {
      confirmed = child?.ready.frozen ? child : null;
    },
    async activity() {
      try {
        return (await health()).working > 0 ? "busy" : "idle";
      } catch {
        return "unavailable";
      }
    },
    async freeze() {
      frozen = true;
      const child = current();
      if (!child) throw new Error("The local runner is unavailable");
      await child.fence(true, FENCE_ANSWER_MS);
      if (!frozen || current() !== child)
        throw new Error("The local runner changed while freezing");
      confirmed = child;
      log.info({ pid: child.pid }, "Local runner frozen");
    },
    async thaw() {
      frozen = false;
      confirmed = null;
      const child = current();
      if (!child) return;
      await child.fence(false, FENCE_ANSWER_MS);
      log.info({ pid: child.pid }, "Local runner thawed");
    },
    async frozenSessions() {
      return (await this.frozenProof()).sessions;
    },
    async frozenProof() {
      const child = current();
      if (!frozen || !child || confirmed !== child)
        throw new Error("The local runner is not confirmed frozen");
      // The child counts its live hosts as `session.list` reads them.
      const sample = await health();
      // The answer must come from the child that confirmed the fence.
      if (current() !== child || confirmed !== child)
        throw new Error("The local runner changed while it was read");
      const runtimeDirectory = dirname(child.ready.socket);
      if (runtimeDirectory !== runnerRuntimeDirectory())
        throw new Error(
          "The local runner answered from a different runtime directory"
        );
      return { sessions: sample.sessions, runtimeDirectory };
    },
  };
}

/**
 * Start this app's local runner as a child (`<this executable> local-runner`)
 * and keep it running: exact build handshake, EOF lifeline, restart with
 * backoff. If it cannot start, operations report unavailable while the
 * supervisor logs, backs off and retries.
 */
export function startLocalRunnerProcess(options: {
  onUpcall?: UpcallHandler;
  stateRoot: string;
  filesRoot: string;
  launchEnvironment?: string;
  build: { version: string; revision: string | null };
  log: LocalRunnerLog;
  /** Start frozen (an update's probation): writes are refused until `thaw`. */
  frozen?: boolean;
  /**
   * Bindings for sessions older builds started, read fresh each time. Sent
   * to every child that comes up thawed and again after `thaw`; the child
   * keeps any binding it already holds, so repeating is safe.
   */
  bindings?: () => Promise<LauncherBinding[]>;
  onReady?: () => void;
  /** The child's argv; default this executable's own `local-runner` mode. */
  command?: string[];
}): LocalRunnerProcess | undefined {
  const registration = runnerIdentities.builtIn();
  if (!registration) return undefined;
  const { log } = options;
  const importBindings = async (child: LaunchedRunner) => {
    if (!options.bindings) return;
    // The database read and the child's answer share one deadline, so a
    // stuck read cannot hold the endpoint back forever.
    const deadline = Date.now() + IMPORT_ANSWER_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const bindings = await Promise.race([
        options.bindings(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error("Reading the local runner bindings timed out")),
            IMPORT_ANSWER_MS
          );
        }),
      ]).finally(() => clearTimeout(timer));
      const answer = await child.importBindings(
        bindings,
        Math.max(1, deadline - Date.now())
      );
      if (answer.error || answer.invalid)
        log.warn(
          { pid: child.pid, ...answer },
          "Local runner did not store every binding"
        );
      else if (!answer.frozen)
        log.info(
          {
            pid: child.pid,
            added: answer.added,
            kept: answer.kept,
          },
          "Local runner bindings imported"
        );
    } catch (err) {
      log.warn({ pid: child.pid, err }, "Local runner binding import failed");
    }
  };
  // The child callers can reach now; the health watchdog counts from here.
  const startupStatus = createLocalRunnerStatus();
  let exposed: LaunchedRunner | null = null;
  const runnerId = runnerIdToWire(LOCAL_RUNNER_ID());
  const runner = new LocalRunnerSession({
    onUpcall: options.onUpcall,
    description: {
      runnerId: LOCAL_RUNNER_ID(),
      displayName: "Local",
      build: {
        version: options.build.version,
        ...(options.build.revision && { revision: options.build.revision }),
      },
      protocol: RUNNER_WIRE_VERSION,
      engines: [],
      capabilities: {},
    },
  });
  const fence = createLocalRunnerFence({
    runner,
    current: () =>
      supervisor.state.state === "ready" ? supervisor.state.runner : null,
    frozen: options.frozen === true,
    log,
  });
  const supervisor = superviseRunner({
    // Match the existing outer probation bound. A slow machine may roll back
    // safely; do not repeatedly kill a start that could finish within that bound.
    readyTimeoutMs: 180_000,
    command: options.command ?? selfCommand("local-runner"),
    // Main's child-environment scrub: no database URL, tokens or API keys.
    env: {
      ...childProcessEnv(),
      RUNNER_LOCAL_LAUNCH: options.launchEnvironment,
    },
    start: {
      build: {
        version: options.build.version,
        ...(options.build.revision && { revision: options.build.revision }),
      },
      roots: { state: options.stateRoot, files: options.filesRoot },
      config: {
        baseDirectory: process.cwd(),
        runnerId,
        displayName: "Local",
        engines: [],
        // The child's environment is scrubbed; the host's argv is the app's.
        hostCommand: serverHostCommand(),
      },
    },
    frozen: () => fence.wanted,
    health: {
      probe: async (signal) => {
        const child = exposed;
        try {
          const answer = await runner.call(
            "runner.health",
            {},
            { wait: false, signal }
          );
          if (startupStatus.current.state !== "ready")
            await runner.call("runner.describe", {}, { wait: false, signal });
          if (
            child &&
            exposed === child &&
            startupStatus.current.state !== "ready"
          ) {
            startupStatus.ready();
            options.onReady?.();
          }
          return answer;
        } catch (error) {
          if (child && exposed === child) startupStatus.failed(error);
          throw error;
        }
      },
      // A child still importing bindings has no endpoint yet; it is not hung.
      exposed: (child) => exposed === child,
    },
    onStderr: (line) => log.info({ localRunner: line }, "Local runner output"),
    onState(state) {
      fence.ready(state.state === "ready" ? state.runner : null);
      if (state.state === "starting") startupStatus.starting();
      if (state.state === "ready") {
        const { pid, ready } = state.runner;
        log.info({ pid }, "Local runner ready");
        void (async () => {
          // Existing checkouts must be imported before callers can use this endpoint.
          // A frozen child stores nothing; `thaw` sends the import instead.
          if (!ready.frozen) await importBindings(state.runner);
          if (
            supervisor.state.state !== "ready" ||
            supervisor.state.runner !== state.runner
          )
            return;
          runner.setEndpoint({ socket: ready.socket, nonce: ready.nonce });
          exposed = state.runner;
          // A start-up self-check over the same operation socket.
          const signal = AbortSignal.timeout(10_000);
          void Promise.all([
            runner.call("runner.describe", {}, { wait: true, signal }),
            runner.call("runner.health", {}, { wait: true, signal }),
          ])
            .then(([description, health]) => {
              if (
                supervisor.state.state !== "ready" ||
                supervisor.state.runner !== state.runner
              )
                return;
              if (startupStatus.current.state !== "ready") {
                startupStatus.ready();
                options.onReady?.();
              }
              log.info(
                {
                  pid,
                  build: description.build,
                  sessions: health.sessions,
                  memoryUsed: health.memoryUsed,
                },
                "Local runner answered describe and health"
              );
            })
            .catch((err: unknown) => {
              if (
                supervisor.state.state === "ready" &&
                supervisor.state.runner === state.runner
              )
                startupStatus.failed(err);
              log.warn(
                { pid, err },
                "Local runner did not answer describe and health"
              );
            });
        })().catch((err: unknown) =>
          log.warn({ pid, err }, "Local runner startup failed")
        );
      } else if (state.state === "waiting") {
        startupStatus.failed(state.error);
        exposed = null;
        runner.setEndpoint(null);
        log.warn(
          {
            reason: (state.error as { reason?: string }).reason,
            err: state.error.message,
            retryInMs: state.retryInMs,
          },
          "Local runner is not running; retrying"
        );
      }
    },
  });
  return {
    runner,
    get status() {
      return startupStatus.current;
    },
    get frozen() {
      return fence.wanted;
    },
    activity: fence.activity,
    freeze: fence.freeze,
    async thaw() {
      await fence.thaw();
      const child =
        supervisor.state.state === "ready" ? supervisor.state.runner : null;
      if (child) await importBindings(child);
    },
    frozenSessions: fence.frozenSessions.bind(fence),
    frozenProof: fence.frozenProof,
    async stop(graceMs = 3_000) {
      runner.close();
      await supervisor.stop(graceMs);
    },
  };
}

/** The adapter owns target routing and disconnected-inventory presentation. */
export function scopedEngineCalls(
  local: RunnerEngineCalls | undefined,
  remote:
    | {
        callEngine<K extends EngineHostCallName>(
          runnerId: string,
          op: K,
          request: Req<K>,
          options?: CallOptions<K>
        ): Promise<CallResult<K>>;
        engineInventorySnapshot?(
          runnerId: string
        ): Res<"engine.list">["entries"] | undefined;
        lastEngineInventory?(
          runnerId: string
        ): Res<"engine.list">["entries"] | undefined;
      }
    | undefined,
  scope: EngineScope,
  liveInventory = false
): RunnerEngineCalls {
  if (local && scope.runnerId === local.settings.runnerId) return local;
  const runnerId = scope.runnerId;
  return {
    settings: enrolledRunnerSettings(runnerId),
    call: async (op, request, options) => {
      if (!remote)
        throw new RunnerCallError({
          code: "unavailable",
          message: "The runner is unavailable.",
        });
      if (op === "engine.list" && !(request as Req<"engine.list">).refresh) {
        const cached = remote.engineInventorySnapshot?.(runnerId);
        if (cached) return { entries: cached } as CallResult<typeof op>;
      }
      try {
        return await (options
          ? remote.callEngine(runnerId, op, request, options)
          : remote.callEngine(runnerId, op, request));
      } catch (error) {
        if (
          liveInventory ||
          op !== "engine.list" ||
          !(error instanceof RunnerCallError) ||
          !["unavailable", "unknown_outcome", "fenced"].includes(error.code)
        )
          throw error;
        const last = remote.lastEngineInventory?.(runnerId);
        return {
          entries: last?.map((entry) => ({ ...entry, actions: [] })) ?? [],
          available: last !== undefined,
        } as CallResult<typeof op>;
      }
    },
  };
}

export { engineScopeForRunner } from "./placement.js";

/** Bootstrap metadata: the child must know which server executable mode starts hosts. */
function serverHostCommand(): string[] {
  const override = process.env.RUNNER_HOST_COMMAND;
  if (override) {
    try {
      const value = JSON.parse(override);
      if (Array.isArray(value)) return value.map(String);
    } catch {}
    return override.split(/\s+/).filter(Boolean);
  }
  return selfCommand("agent-host");
}
