import {
  localRunnerSettings,
  enrolledRunnerSettings,
  type RunnerSettings,
} from "./settings-namespace.js";
import type {
  EngineScope,
  EngineHostCallName,
} from "@dispatch/runner-protocol/engine-management";
import { resolveTilde } from "../shared/lib/resolve-tilde.js";
import {
  operations,
  RunnerCallError,
  runnerIdToWire,
  type CallOptions,
  type OperationSpec,
  type Req,
  type Res,
  type Runner,
  type RunnerDescription,
} from "@dispatch/runner-protocol/contract";
import { RUNNER_WIRE_VERSION } from "@dispatch/runner-protocol";
import {
  selfCommand,
  superviseRunner,
  type LaunchedRunner,
  type LauncherBinding,
} from "@dispatch/runner-client/launcher";
import { LocalRunnerSession } from "@dispatch/runner-client/session";
export { operationChannel } from "@dispatch/runner-client/session";
import { childProcessEnv } from "../shared/process/child-environment.js";
import { inProcessPorts } from "./in-process.js";
import type {
  InProcessEngines,
  InProcessPorts,
} from "@dispatch/runner-protocol/in-process";
export type { InProcessEngines } from "@dispatch/runner-protocol/in-process";
import { LOCAL_RUNNER_ID, controllerPlacement } from "./placement.js";
import {
  createLocalCheckoutRunner as createLocalCheckoutClient,
  readAtChild,
  untilAborted,
  type CheckoutSession,
} from "@dispatch/runner-client/checkout";
export {
  recordedCheckoutDirectory,
  recordedDiffDirectory,
  type CheckoutSession,
} from "@dispatch/runner-client/checkout";
import { AgentError } from "../agents/errors.js";

// Public file helpers enter through the same client boundary as session calls.
export {
  withSessionFileBlob,
  sessionFileBlob,
  sessionFileBytesBlob,
  takeSessionFileBytes,
  readSessionFileBlob,
  type SessionFileSource,
  type SessionFileBlob,
} from "@dispatch/runner-client/session-files";

/** The update hold belongs to the controller process, across child restarts. */
const updateFences = new WeakMap<object, () => boolean>();

/** Compose the Local transport with this controller's native ports and errors. */
export function createLocalCheckoutRunner(
  agent: CheckoutSession | undefined,
  description: RunnerDescription,
  child?: Runner
): Runner {
  return createLocalCheckoutClient({
    agent,
    description,
    child,
    ports: inProcessPorts,
    origin: controllerPlacement,
    expandPath: resolveTilde,
    invalidWorkspace: (message) => new AgentError(message, 400),
    isFrozen: () => !!child && !!updateFences.get(child)?.(),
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
};

export type EngineCallName =
  | "engine.models"
  | "engine.usage"
  | "engine.quota.reset"
  | "engine.update.inspect"
  | "engine.update.spawn"
  | "engine.update.release"
  | "engine.update.probe"
  | "engine.operation"
  | "engine.plugin.status"
  | "engine.plugin.apply"
  | "engine.list"
  | "engine.login.start"
  | "engine.login.submit"
  | "engine.login.status"
  | "engine.login.cancel";

/** Engine inventory and sign-in on one runner, by protocol operation. */
export type RunnerEngineCalls = EngineCalls & { settings: RunnerSettings };

export type EngineCalls = {
  call<K extends EngineCallName>(
    op: K,
    input: Req<K>,
    options?: CallOptions<K>
  ): Promise<Res<K>>;
};

/** A call the child never answered: it was not there, or went mid-call. */
const childMissed = (error: unknown) =>
  error instanceof RunnerCallError &&
  (error.code === "unavailable" ||
    error.code === "unknown_outcome" ||
    error.code === "fenced");

/** The child's engine port in this process, with the app's configured CLIs. */
export function inProcessEngines(
  bins: Parameters<InProcessPorts<Buffer>["localEnginePort"]>[0],
  frozen: () => boolean = () => false
): InProcessEngines {
  const port = inProcessPorts().localEnginePort(bins);
  const guard =
    <A extends unknown[], R>(run: (...args: A) => R) =>
    (...args: A): R => {
      if (frozen())
        throw new RunnerCallError({
          code: "fenced",
          message: "The runner is frozen for an update",
        });
      return run(...args);
    };
  port.models = guard(port.models.bind(port));
  port.quotaReset = guard(port.quotaReset.bind(port));
  port.updateSpawn = guard(port.updateSpawn.bind(port));
  port.updateRelease = guard(port.updateRelease.bind(port));
  port.pluginApply = guard(port.pluginApply.bind(port));
  return port;
}

/**
 * The local placement's engines: in the child when it serves, else in
 * process with the same port (R3, as for reads). A sign-in the child does
 * not know may be one started in process while it was away, so a login
 * looked up by ID is asked of both.
 */
export function localEngineCalls(
  child: () => Runner | undefined,
  inProcess: InProcessEngines
): RunnerEngineCalls {
  async function here<K extends EngineCallName>(
    op: K,
    input: Req<K>,
    options?: CallOptions<K>
  ): Promise<Res<K>> {
    switch (op) {
      case "engine.models":
        return (await inProcess.models(
          input as Req<"engine.models">
        )) as Res<K>;
      case "engine.usage":
        return (await inProcess.usage(input as Req<"engine.usage">)) as Res<K>;
      case "engine.quota.reset":
        return (await inProcess.quotaReset(
          input as Req<"engine.quota.reset">
        )) as Res<K>;
      case "engine.update.inspect":
        return (await inProcess.updateInspect(
          input as Req<"engine.update.inspect">
        )) as Res<K>;
      case "engine.update.spawn":
        return (await inProcess.updateSpawn(
          input as Req<"engine.update.spawn">
        )) as Res<K>;
      case "engine.update.release":
        return (await inProcess.updateRelease(
          input as Req<"engine.update.release">
        )) as Res<K>;
      case "engine.update.probe":
        return (await inProcess.updateProbe(
          input as Req<"engine.update.probe">
        )) as Res<K>;
      case "engine.operation":
        return (await inProcess.operation(
          input as Req<"engine.operation">
        )) as Res<K>;
      case "engine.plugin.status":
        return (await inProcess.pluginStatus(
          input as Req<"engine.plugin.status">
        )) as Res<K>;
      case "engine.plugin.apply":
        return (await inProcess.pluginApply(
          input as Req<"engine.plugin.apply">
        )) as Res<K>;
      case "engine.list":
        return (await inProcess.list(input as Req<"engine.list">)) as Res<K>;
      case "engine.login.start":
        return (await inProcess.loginStart(
          input as Req<"engine.login.start">,
          (login) =>
            (
              options as CallOptions<"engine.login.start"> | undefined
            )?.onEvent?.({ type: "login_update", login })
        )) as Res<K>;
      case "engine.login.submit":
        return (await inProcess.loginSubmit(
          input as Req<"engine.login.submit">
        )) as Res<K>;
      case "engine.login.status":
        return (await inProcess.loginStatus(
          input as Req<"engine.login.status">
        )) as Res<K>;
      default:
        return (await inProcess.loginCancel(
          input as Req<"engine.login.cancel">
        )) as Res<K>;
    }
  }
  return {
    settings: localRunnerSettings,
    async call(op, input, options) {
      const runner = child();
      // Mutation replay protection belongs to the owning host. A lost
      // acknowledgement must not replay against a restarted or fallback host.
      const singleAttempt =
        op === "engine.quota.reset" ||
        op === "engine.update.spawn" ||
        op === "engine.update.release" ||
        op === "engine.plugin.apply";
      // A sign-in is unchanged: it may wait for a restarting child (and a
      // fenced one is made here, in the engine's own store). Every other
      // operation is one attempt: a read then runs here at once.
      const signIn =
        op === "engine.login.start" ||
        op === "engine.login.submit" ||
        op === "engine.login.cancel";
      // A read (the contract's retry rule) is waited for at the child, as
      // checkout reads are: never run here while the child may be running it
      // (`engine.models` starts an engine session).
      const read =
        !signIn && (operations[op] as OperationSpec).retry.kind === "read";
      if (runner?.connection.state === "ready")
        try {
          if (read)
            return await readAtChild(
              (attempt) =>
                runner.call(op, input, { ...options, ...attempt } as never),
              options?.signal
            );
          const attempt = signIn ? options : { ...options, wait: false };
          return await runner.call(op, input, attempt);
        } catch (error) {
          if (
            op === "engine.models" &&
            error instanceof RunnerCallError &&
            error.code === "fenced"
          )
            throw error;
          if (
            singleAttempt &&
            (!(error instanceof RunnerCallError) ||
              error.code !== "unavailable")
          )
            throw error;
          const byId = op !== "engine.list" && op !== "engine.login.start";
          if (
            !childMissed(error) &&
            !(
              byId &&
              error instanceof RunnerCallError &&
              error.code === "not_found"
            )
          )
            throw error;
          options?.signal?.throwIfAborted();
        }
      // The caller's cancellation ends the wait here too.
      return untilAborted(here(op, input, options), options?.signal);
    },
  };
}

/** The child as a `Runner`, while the app has one. */
export function localRunnerOf(process: LocalRunnerProcess | undefined) {
  return process?.runner;
}

export type LocalRunnerProcess = LocalRunnerFence & {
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
  ready: Pick<LaunchedRunner["ready"], "frozen">;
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
      const child = current();
      if (!frozen || !child || confirmed !== child)
        throw new Error("The local runner is not confirmed frozen");
      // The child counts its live hosts as `session.list` reads them.
      const sample = await health();
      // The answer must come from the child that confirmed the fence.
      if (current() !== child || confirmed !== child)
        throw new Error("The local runner changed while it was read");
      return sample.sessions;
    },
  };
}

/**
 * Start this app's local runner as a child (`<this executable> local-runner`)
 * and keep it running: exact build handshake, EOF lifeline, restart with
 * backoff. It never blocks start-up, and nothing is routed through it yet:
 * if it cannot start, the app logs, backs off and retries.
 */
export function startLocalRunnerProcess(options: {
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
}): LocalRunnerProcess {
  const { log } = options;
  const importBindings = async (child: LaunchedRunner) => {
    if (!options.bindings) return;
    try {
      const answer = await child.importBindings(
        await options.bindings(),
        IMPORT_ANSWER_MS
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
  const runnerId = runnerIdToWire(LOCAL_RUNNER_ID);
  const runner = new LocalRunnerSession({
    description: {
      runnerId: LOCAL_RUNNER_ID,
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
  // The adapter's mutations made in process answer to this same fence.
  updateFences.set(runner, () => fence.wanted);
  const supervisor = superviseRunner({
    command: options.command ?? selfCommand("local-runner"),
    // Main's child-environment scrub: no database URL, tokens or API keys.
    env: {
      ...childProcessEnv(),
      DISPATCH_LOCAL_RUNNER_LAUNCH: options.launchEnvironment,
    },
    start: {
      build: {
        version: options.build.version,
        ...(options.build.revision && { revision: options.build.revision }),
      },
      roots: { state: options.stateRoot, files: options.filesRoot },
      config: {
        runnerId,
        displayName: "Local",
        engines: [],
        // The child's environment is scrubbed; the host's argv is the app's.
        hostCommand: inProcessPorts().hostCommand(),
      },
    },
    frozen: () => fence.wanted,
    onStderr: (line) => log.info({ localRunner: line }, "Local runner output"),
    onState(state) {
      fence.ready(state.state === "ready" ? state.runner : null);
      if (state.state === "ready") {
        const { pid, ready } = state.runner;
        log.info({ pid }, "Local runner ready");
        runner.setEndpoint({ socket: ready.socket, nonce: ready.nonce });
        // A frozen child stores nothing; `thaw` sends the import instead.
        if (!ready.frozen) void importBindings(state.runner);
        // A start-up self-check over the socket; nothing else uses it yet.
        const signal = AbortSignal.timeout(10_000);
        void Promise.all([
          runner.call("runner.describe", {}, { signal }),
          runner.call("runner.health", {}, { signal }),
        ])
          .then(([description, health]) => {
            options.onReady?.();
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
          .catch((err: unknown) =>
            log.warn(
              { pid, err },
              "Local runner did not answer describe and health"
            )
          );
      } else if (state.state === "waiting") {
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
    get frozen() {
      return fence.wanted;
    },
    activity: fence.activity,
    freeze: fence.freeze,
    async thaw() {
      await fence.thaw();
      const child =
        supervisor.state.state === "ready" ? supervisor.state.runner : null;
      if (child) void importBindings(child);
    },
    frozenSessions: fence.frozenSessions,
    async stop(graceMs = 3_000) {
      runner.close();
      await supervisor.stop(graceMs);
    },
  };
}

/** The adapter owns target routing and disconnected-inventory presentation. */
export function scopedEngineCalls(
  local: RunnerEngineCalls,
  remote:
    | {
        callEngine<K extends EngineHostCallName>(
          runnerId: string,
          op: K,
          request: Req<K>
        ): Promise<Res<K>>;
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
  if (scope.kind === "local") return local;
  const runnerId = scope.runnerId;
  return {
    settings: enrolledRunnerSettings(runnerId),
    call: async (op, request) => {
      if (!remote)
        throw new RunnerCallError({
          code: "unavailable",
          message: "The runner is unavailable.",
        });
      if (op === "engine.list" && !(request as Req<"engine.list">).refresh) {
        const cached = remote.engineInventorySnapshot?.(runnerId);
        if (cached) return { entries: cached } as Res<typeof op>;
      }
      try {
        return await remote.callEngine(runnerId, op, request);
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
        } as Res<typeof op>;
      }
    },
  };
}

/** The legacy local identity is an alias of the controller runner. */
export function engineScopeForRunner(runnerId: string): EngineScope {
  return runnerId === runnerIdToWire(LOCAL_RUNNER_ID)
    ? { kind: "local" }
    : { kind: "runner", runnerId };
}
