import {
  sessionEventIngress,
  normalizeUpdate,
  normalizeSettings,
  normalizeCommands,
  normalizeUsage,
  mapErrorKind,
  type NormalizerContext,
} from "../session-events/normalize.js";
import type {
  SessionSetting,
  SessionCommand,
} from "@dispatch/runner-protocol/contract";
type DriverUpdate = acp.SessionUpdate;
type DriverUsage = acp.Usage;
import {
  SESSION_EVENTS_VERSION,
  type SessionIdentity,
} from "@dispatch/runner-protocol/contract";
import { profileFilesLabel } from "../embedding.js";
import {
  BUNDLED_ADAPTERS,
  TESTED_ADAPTERS,
} from "../session-events/adapters.generated.js";
import type { ServiceMcp } from "@dispatch/runner-protocol";
import {
  backgroundIngress,
  backgroundCapability,
  supportsBackground,
  type BackgroundNotification,
} from "./background-ingress.js";
import { BackgroundWorkRegistry } from "./background-work.js";
import { setTimeout as delay } from "node:timers/promises";
import { ConnectionQuota } from "./quota.js";
import { parseMcpInventory } from "./mcp-inventory.js";
import { PermissionRequests } from "./permissions.js";
import {
  AUTHENTICATION_REQUIRED,
  type BackgroundSnapshot,
  type Effort,
  type McpInventoryResult as AgentMcpInventoryResponse,
  type PermissionRequest as AgentPermissionRequest,
  type PromptImage,
  type CallerSource,
} from "./types.js";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { access, constants as fsConstants } from "node:fs/promises";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type { EngineSpec } from "./engine-spec.js";
import { readPromptImages } from "./prompt-images.js";

export type {
  BackgroundSnapshot,
  Effort,
  McpInventoryResult,
  PermissionRequest,
  PromptImage,
  CallerSource,
} from "./types.js";

/**
 * Advertise the UNSTABLE session notices and compaction updates. Without
 * them the adapters fold the same information into agent text, as they did
 * before.
 */
export function unstableSessionCapabilities(): acp.ClientSessionCapabilities {
  return { notices: {}, compaction: {} };
}

export type DriverLaunch = {
  agentId: string;
  cwd: string;
  engine: EngineSpec;
  /** Claude must choose its model before the SDK resolves launch effort. */
  model?: string | null;
  /** Resolved launch effort; null leaves the CLI settings in control. */
  effort?: Effort | null;
  /** Fixed guidance for engines that support a system prompt; null otherwise. */
  systemPromptAppend: string | null;
  /** Task context plus any first-message guidance, once per host start. */
  firstPromptAppend?: string | null;
  mcp?: ServiceMcp;
  /** Resume this ACP session when set; falls back to a new one if the engine lost it. */
  sessionId: string | null;
  env: NodeJS.ProcessEnv;
};

export type { DriverEvent } from "@dispatch/runner-protocol/host";
import type { DriverEvent } from "@dispatch/runner-protocol/host";

export type DriverListener = (event: DriverEvent) => void;

export type { DriverLogger } from "@dispatch/runner-protocol/host";
import type { DriverLogger } from "@dispatch/runner-protocol/host";

export type ChildProcessLike = Pick<
  ChildProcess,
  "stdin" | "stdout" | "stderr" | "on" | "kill" | "killed" | "pid"
>;

export type SpawnFn = (
  bin: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv }
) => ChildProcessLike;

type ExitInfo = { code: number | null; signal: string | null; error?: Error };

type Live = {
  quota: ConnectionQuota;
  supportsQuota: boolean;
  supportsImages: boolean;
  mcpInventorySupported: boolean;
  backgroundWork: BackgroundWorkRegistry;
  /** Retained past an HTTP timeout so retries never accumulate native RPCs. */
  inventoryRead?: Promise<unknown>;
  steeringSupported: boolean;
  /**
   * How steering reaches the engine: the `_session/steering` extension, or
   * (Antigravity) a second `session/prompt` sent while the turn runs, which
   * the engine folds into that turn.
   */
  steeringVia: "extension" | "prompt";
  /**
   * The newest `session/prompt` request of the open turn. A prompt-steered
   * turn hands its tail to each follow-up, and settles when the last
   * request does.
   */
  turnRequest: Promise<acp.PromptResponse> | null;
  pickupReceiptsSupported: boolean;
  promptReceiptsSupported: boolean;
  steeringReceipts: Map<
    string,
    { source?: CallerSource; accepted: boolean; pickedUpAt?: string }
  >;
  turnOpen: boolean;
  steering: Promise<unknown>;
  engine: EngineSpec["id"];
  firstPromptAppend: string | null;
  child: ChildProcessLike;
  conn: acp.ClientSideConnection;
  sessionId: string;
  startedAt: string;
  exited: Promise<ExitInfo>;
  stopping: boolean;
  cancelling: boolean;
  config: { options: acp.SessionConfigOption[] };
  commands: { list: acp.AvailableCommand[] };
  /** From a prompt's `turn started` to its `turn settled`, both emitted. */
  prompting: boolean;
  /** A turn the engine started on its own, between prompts. */
  selfTurn: SelfTurn | null;
  /** Tool calls this session has announced; a repeat is not new work. */
  toolCalls: Set<string>;
  /**
   * Codex: the engine turns seen starting while a prompt was in flight, in
   * order, and whether each has completed. One that is not the prompt's
   * and still runs when the prompt settles is a turn of the engine's own.
   */
  promptTurns: Map<string, boolean>;
};

type SelfTurn = {
  /** Codex names its turns; Claude's are told apart by order alone. */
  turnId?: string;
  cancelled: boolean;
  /** Tool calls still running: a long tool is not a silent turn. */
  running: Set<string>;
  timer: NodeJS.Timeout | null;
  /** Resolves when the turn settles; a prompt waits on it. */
  done: Promise<void>;
  resolve: () => void;
};

/**
 * Claude's result origins for work the model did on its own; the adapter
 * tags the cycle's final `usage_update` with one (see claude-agent-acp's
 * AUTONOMOUS_RESULT_ORIGINS). `human` and `channel` end a prompt's turn.
 */
const AUTONOMOUS_ORIGINS = new Set([
  "task-notification",
  "peer",
  "coordinator",
  "observer",
  "observer-activity",
]);
/** Updates that are work, and so can begin a turn the engine started itself. */
const CONTENT_UPDATES = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);
const TOOL_CALLS_REMEMBERED = 1_000;
/**
 * A self-started turn whose end signal never came: settle it after this long
 * without an update and with no tool running, so the agent does not show as
 * working, and hold its queue, for ever.
 */
const SELF_TURN_QUIET_MS = 10 * 60_000;
/** After Stop, the engine has this long to wind the turn down quietly. */
const SELF_TURN_CANCEL_QUIET_MS = 10_000;

const SELF_STARTED_TEXT = "The agent started this turn on its own.";

/**
 * The `usage_update` Claude sends when a cycle's result arrives, which ends
 * the cycle whatever its origin. The adapter routes an absent, unclassified
 * or unknown origin to the user's lane, so with no prompt in flight the
 * origin is only a hint; only the result-time update carries a cost (the
 * mid-stream, compaction and rate-limit ones do not).
 */
function isClaudeResultUsage(update: DriverUpdate): boolean {
  if (update.sessionUpdate !== "usage_update") return false;
  return (
    update.cost != null || AUTONOMOUS_ORIGINS.has(claudeOrigin(update) ?? "")
  );
}

function claudeOrigin(update: DriverUpdate): string | null {
  const origin = update._meta?.["_claude/origin"];
  const kind =
    origin && typeof origin === "object"
      ? (origin as { kind?: unknown }).kind
      : undefined;
  return typeof kind === "string" ? kind : null;
}

/**
 * Codex's app-server turn boundaries, which our codex-acp patch
 * forwards as a `session_info_update` carrying `_meta["dispatch/turn"]`.
 */
function codexTurnMarker(update: DriverUpdate): {
  state: "started" | "completed";
  turnId: string;
  status?: string;
  error?: string;
} | null {
  if (update.sessionUpdate !== "session_info_update") return null;
  const marker = update._meta?.["dispatch/turn"];
  if (!marker || typeof marker !== "object") return null;
  const { state, turnId, status, error } = marker as Record<string, unknown>;
  if (
    (state !== "started" && state !== "completed") ||
    typeof turnId !== "string"
  )
    return null;
  return {
    state,
    turnId,
    ...(typeof status === "string" ? { status } : {}),
    ...(typeof error === "string" ? { error } : {}),
  };
}

/** The engine turn a prompt ran as, when the (patched) adapter says. */
function promptTurnIdOf(res: acp.PromptResponse): string | undefined {
  const turn = res._meta?.["dispatch/turn"];
  const turnId =
    turn && typeof turn === "object"
      ? (turn as { turnId?: unknown }).turnId
      : undefined;
  return typeof turnId === "string" ? turnId : undefined;
}

/**
 * One turn's usage across the requests a prompt-steered turn ran as. An
 * engine that hands a turn on answers the earlier request without usage.
 */
function addUsage(
  a: DriverUsage | undefined,
  b: DriverUsage | undefined
): DriverUsage | undefined {
  if (!a || !b) return a ?? b;
  const sum = (x?: number | null, y?: number | null) =>
    x == null && y == null ? undefined : (x ?? 0) + (y ?? 0);
  return {
    ...a,
    ...b,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(sum(a.thoughtTokens, b.thoughtTokens) !== undefined
      ? { thoughtTokens: sum(a.thoughtTokens, b.thoughtTokens) }
      : {}),
    ...(sum(a.cachedReadTokens, b.cachedReadTokens) !== undefined
      ? { cachedReadTokens: sum(a.cachedReadTokens, b.cachedReadTokens) }
      : {}),
    ...(sum(a.cachedWriteTokens, b.cachedWriteTokens) !== undefined
      ? { cachedWriteTokens: sum(a.cachedWriteTokens, b.cachedWriteTokens) }
      : {}),
  };
}

const STDERR_TAIL_LINES = 20;
const STDERR_LINE_MAX_CHARS = 1024;
const STDERR_TAIL_MAX_CHARS = 8 * 1024;
/**
 * Shared with the supervisor so its shutdown deadline covers every stop phase.
 */
export const TEARDOWN_STEP_MS = 1_500;
// Leave headroom under the server's 60s launch deadline for transport and teardown.
const HANDSHAKE_TIMEOUT_MS = 45_000;

/**
 * The ACP SDK reports an agent-side exception as JSON-RPC "Internal error"
 * and keeps the real message in `data.details` (the agent itself does the
 * same for a failed turn), so surface that detail instead of the bare code.
 * An `errorKind` in the data is a category for the client to act on, not
 * words for a reader: it comes back on its own and stays out of the text,
 * and a message that has one drops the generic "Internal error" label.
 */
function describeRpcError(
  err: unknown,
  engine: EngineSpec["id"]
): {
  message: string;
  errorKind?: string;
} {
  if (!(err instanceof Error)) return { message: String(err) };
  if ((err as { code?: number }).code === -32000) {
    const [name, command] = {
      claude: ["Claude", "claude auth login"],
      codex: ["Codex", "codex login"],
      opencode: ["OpenCode", "opencode auth login"],
      antigravity: ["Antigravity", "agy acp --login"],
    }[engine];
    return {
      message: `${name} sign-in required. Run \`${command}\` in a terminal on the machine running this runner, using the same OS account as the runner. Then restart this agent and resend your message.`,
      errorKind: AUTHENTICATION_REQUIRED,
    };
  }
  // Claude also sends its legacy rate_limit classification. The ACP
  // quota code wins and the remaining provider data is not display text.
  if ((err as { code?: number }).code === -32003)
    return {
      message: err.message.trim() || "Quota exceeded",
      errorKind: "-32003",
    };
  const raw = (err as { data?: unknown }).data;
  let data = raw;
  let errorKind: string | undefined;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const { errorKind: kind, ...rest } = raw as Record<string, unknown>;
    if (typeof kind === "string") {
      errorKind = kind;
      data = rest;
    }
  }
  let detail: string | null = null;
  if (typeof data === "string") detail = data;
  else if (data && typeof data === "object") {
    const details = (data as { details?: unknown }).details;
    if (typeof details === "string") detail = details;
    else if (Object.keys(data).length > 0) detail = JSON.stringify(data);
  }
  let message =
    detail && !err.message.includes(detail)
      ? `${err.message}: ${detail}`
      : err.message;
  if (errorKind) {
    message = message.replace(/^Internal error: (?=\S)/, "");
  }
  return errorKind ? { message, errorKind } : { message };
}

/**
 * Resolve against the service PATH, not the login shell, and report the
 * relevant setting when the executable is missing.
 */
export async function resolveExecutable(
  bin: string,
  env: NodeJS.ProcessEnv,
  isPackageBinDir: (dir: string) => boolean
): Promise<string> {
  const executable = async (candidate: string) => {
    try {
      await access(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (bin.includes("/")) {
    const absolute = path.resolve(bin);
    if (await executable(absolute)) return absolute;
    throw new Error(`${bin} is not executable at ${absolute}`);
  }
  const searchPath = env.PATH ?? process.env.PATH ?? "";
  for (const dir of searchPath.split(path.delimiter)) {
    // Relative entries resolve against whatever cwd; a package's bin dir
    // holds a dependency's copy of the CLI (see isPackageBinDir).
    if (!path.isAbsolute(dir) || isPackageBinDir(dir)) continue;
    const candidate = path.join(dir, bin);
    if (await executable(candidate)) return candidate;
  }
  throw new Error(
    `${bin} was not found on PATH (${searchPath}); configure PATH in ${profileFilesLabel()} or set the engine's CLI to an absolute path`
  );
}

export type DriverProcessOwnership = {
  ownedEnvironment(env: NodeJS.ProcessEnv): {
    marker: string;
    env: NodeJS.ProcessEnv;
  };
  killOwnedProcesses(marker: string): void;
};

function defaultSpawn(
  bin: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
  ownership: DriverProcessOwnership
): ChildProcessLike {
  // Its own process group: an adapter spawns the engine CLI as a child of
  // its own, and a signal to the adapter alone leaves that CLI running with
  // full-access permissions and a live MCP token. signalChild targets the
  // group.
  const owned = ownership.ownedEnvironment(opts.env);
  const child = nodeSpawn(bin, args, {
    ...opts,
    env: owned.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  ownedChildren.set(child, owned.marker);
  return child;
}

const ownedChildren = new WeakMap<object, string>();

/**
 * Signal the child and everything it spawned. The group is addressed by
 * the child's pid (it leads its own group, see defaultSpawn); a child
 * without a pid, or one whose group is already gone, gets the plain kill.
 */
function signalChild(
  child: ChildProcessLike,
  signal: NodeJS.Signals,
  ownership: DriverProcessOwnership
): void {
  const marker = ownedChildren.get(child);
  let cleanupError: unknown;
  if (marker && signal === "SIGKILL") {
    try {
      ownership.killOwnedProcesses(marker);
    } catch (err) {
      cleanupError = err;
    }
  }
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      if (cleanupError) throw cleanupError;
      return;
    } catch {
      // ESRCH: the group is gone already. Anything else: fall back to the
      // child itself rather than skip the signal.
    }
  }
  child.kill(signal);
  if (cleanupError) throw cleanupError;
}

function describeExit(exit: ExitInfo): string {
  if (exit.error) {
    const code = (exit.error as NodeJS.ErrnoException).code;
    return code === "ENOENT"
      ? `the agent could not be spawned (${exit.error.message})`
      : exit.error.message;
  }
  return exit.code === null
    ? `the agent exited on signal ${exit.signal}`
    : `the agent exited with code ${exit.code}`;
}

function isCodexSqliteInitializationExit(message: string): boolean {
  // Stable wording from the incident; paths/PIDs and restartable metadata
  // are neither required nor logged by the retry policy.
  return (
    /Codex process has exited with code 1:/.test(message) &&
    /failed to initialize sqlite state runtime under [^\r\n]+: failed to initialize state runtime at /.test(
      message
    )
  );
}

class InitializationExit extends Error {}

export class AcpDriver {
  private readonly identities = new Map<string, SessionIdentity>();
  private readonly starting = new Map<string, AbortController>();
  private readonly permissions: PermissionRequests;
  private readonly live = new Map<string, Live>();
  private readonly listeners = new Set<DriverListener>();
  private readonly spawnFn: SpawnFn;
  private readonly resolveBinary: (
    bin: string,
    env: NodeJS.ProcessEnv
  ) => Promise<string>;

  constructor(
    private readonly opts: {
      spawn?: SpawnFn;
      ownership: DriverProcessOwnership;
      onPermissions?: (
        agentId: string,
        requests: AgentPermissionRequest[]
      ) => void;
      /** The host's PATH lookup (resolveExecutable); tests that spawn a fake skip it. */
      resolveBinary: (bin: string, env: NodeJS.ProcessEnv) => Promise<string>;
      logger: DriverLogger;
      /** Tests shorten the self-started turn watchdog. */
      selfTurnQuietMs?: { quiet: number; cancelled: number };
    }
  ) {
    this.permissions = new PermissionRequests((agentId) => {
      this.opts.onPermissions?.(agentId, this.permissions.list(agentId));
    });
    this.spawnFn =
      opts.spawn ??
      ((bin, args, options) =>
        defaultSpawn(bin, args, options, opts.ownership));
    this.resolveBinary = opts.resolveBinary;
  }

  onEvent(listener: DriverListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  isRunning(agentId: string): boolean {
    return this.live.has(agentId);
  }

  liveAgentIds(): string[] {
    return [...this.live.keys()];
  }

  async start(
    launch: DriverLaunch
  ): Promise<{ sessionId: string; resumed: boolean }> {
    if (this.live.has(launch.agentId) || this.starting.has(launch.agentId)) {
      throw new Error(`the agent is already running for ${launch.agentId}`);
    }
    const controller = new AbortController();
    this.starting.set(launch.agentId, controller);
    const failures: Error[] = [];
    try {
      // Three attempts total; independent hosts remain concurrent. Delay is
      // 250–500ms then 500–1000ms, capped at one second.
      for (let attempt = 1; ; attempt++) {
        controller.signal.throwIfAborted();
        try {
          return await this.startAttempt(launch, controller.signal);
        } catch (err) {
          if (!(err instanceof InitializationExit) || controller.signal.aborted)
            throw err;
          failures.push(err);
          if (attempt === 3) {
            throw new AggregateError(
              failures,
              `Codex SQLite initialization retry exhausted after ${attempt} attempts: ${err.message}`
            );
          }
          this.opts.logger.warn(
            { agentId: launch.agentId, attempt, maxAttempts: 3 },
            "Codex SQLite initialization exited before session creation; retrying"
          );
          await delay(
            Math.min(1000, 250 * 2 ** (attempt - 1) * (1 + Math.random())),
            undefined,
            { signal: controller.signal }
          );
        }
      }
    } finally {
      this.starting.delete(launch.agentId);
    }
  }

  private async startAttempt(
    launch: DriverLaunch,
    signal: AbortSignal
  ): Promise<{ sessionId: string; resumed: boolean }> {
    const { engine } = launch;
    const env: NodeJS.ProcessEnv = {
      ...engine.envDefaults,
      ...launch.env,
      ...engine.env,
    };
    const bin = await this.resolveBinary(engine.bin, env);
    signal.throwIfAborted();
    const child = this.spawnFn(bin, engine.args, { cwd: launch.cwd, env });
    // Opt-in developer capture of inbound ACP wire data; never enabled by default.
    const recordDir = process.env.RUNNER_ACP_RECORD;
    if (recordDir) {
      let recording = true;
      child.stdout?.on("data", (chunk: Buffer) => {
        if (!recording) return;
        try {
          appendFileSync(
            path.join(recordDir, `${launch.agentId}.jsonl`),
            chunk,
            { mode: 0o600 }
          );
        } catch (err) {
          recording = false;
          this.opts.logger.warn(
            { err },
            "ACP fixture recording disabled after write failure"
          );
        }
      });
    }
    const killOnAbort = () =>
      signalChild(child, "SIGKILL", this.opts.ownership);
    signal.addEventListener("abort", killOnAbort, { once: true });
    // Both listeners go on before any await: a spawn failure (ENOENT, EACCES,
    // missing cwd) is an `error` event with no `exit`, and an unhandled one
    // would take the whole server down.
    const stderrTail: string[] = [];
    let settledExit: ExitInfo | null = null;
    const exited = new Promise<ExitInfo>((resolve) => {
      child.on("exit", (code, signal) =>
        resolve({ code, signal: signal ?? null })
      );
      child.on("error", (error: Error) =>
        resolve({ code: null, signal: null, error })
      );
    });
    void exited.then((exit) => {
      settledExit = exit;
      const marker = ownedChildren.get(child);
      if (marker) {
        try {
          this.opts.ownership.killOwnedProcesses(marker);
        } catch (err) {
          this.opts.logger.warn(
            { err, agentId: launch.agentId },
            "adapter descendant cleanup failed"
          );
        }
      }
      this.permissions.cancel(launch.agentId);
    });
    // Bounded by lines and by bytes: the tail lands in a status row the feed
    // reads back on every page, and one line can be a whole JSON dump.
    let stderrBytes = 0;
    child.stderr?.on("data", (chunk: Buffer) => {
      for (const raw of chunk.toString("utf8").split("\n")) {
        if (!raw.trim()) continue;
        const line =
          raw.length > STDERR_LINE_MAX_CHARS
            ? `${raw.slice(0, STDERR_LINE_MAX_CHARS)}…`
            : raw;
        stderrTail.push(line);
        stderrBytes += line.length;
        while (
          stderrTail.length > STDERR_TAIL_LINES ||
          (stderrBytes > STDERR_TAIL_MAX_CHARS && stderrTail.length > 1)
        ) {
          stderrBytes -= stderrTail.shift()?.length ?? 0;
        }
      }
    });

    const config = { options: [] as acp.SessionConfigOption[] };
    const commands: { list: acp.AvailableCommand[] } = { list: [] };
    const normalizer: NormalizerContext = {
      adapter: null,
      droppedKinds: new Set(),
      log: (details) =>
        this.opts.logger.warn(
          { agentId: launch.agentId, ...details },
          "dropped ACP update"
        ),
    };
    const quota = new ConnectionQuota(engine.id);
    let supportsQuota = false;
    const publishIdleQuota = () => {
      const entry = this.live.get(launch.agentId);
      if (
        entry?.quota !== quota ||
        entry.prompting ||
        entry.selfTurn ||
        entry.stopping
      )
        return;
      // A short reply can settle before the CLI reports its plan. Do not
      // wait for the next prompt or synthesize a second turn to deliver it.
      const change = quota.takeChange();
      if (change.quota)
        this.emit({ type: "session_info", agentId: launch.agentId, ...change });
    };
    const client: acp.Client = {
      sessionUpdate: async (params) => {
        const receipt = params.update._meta?.["dispatch/steering"];
        if (
          params.update.sessionUpdate === "session_info_update" &&
          receipt &&
          typeof receipt === "object"
        ) {
          const id = (receipt as { pickedUp?: unknown }).pickedUp;
          const entry = this.live.get(launch.agentId);
          const pending =
            typeof id === "string"
              ? entry?.steeringReceipts.get(id)
              : undefined;
          if (
            entry &&
            params.sessionId === entry.sessionId &&
            pending &&
            typeof id === "string"
          ) {
            pending.pickedUpAt ??= new Date().toISOString();
            if (pending.accepted) this.emitPickup(launch.agentId, entry, id);
          }
          // Never treat uncorrelated or replayed receipts as user content.
          return;
        }
        if (params.update.sessionUpdate === "config_option_update") {
          config.options = params.update.configOptions ?? [];
          // Publish native session settings after the handshake completes.
          if (
            (engine.id === "opencode" || engine.id === "antigravity") &&
            !this.live.has(launch.agentId)
          )
            return;
          this.emit({
            type: "settings",
            agentId: launch.agentId,
            settings: normalizeSettings(config.options),
            source: "engine",
          });
          return;
        } else if (
          params.update.sessionUpdate === "available_commands_update"
        ) {
          commands.list = params.update.availableCommands ?? [];
        }
        const entry = this.live.get(launch.agentId);
        const own = entry && params.sessionId === entry.sessionId;
        if (own) this.beforeUpdate(launch.agentId, entry, params.update);
        const normalized = normalizeUpdate(params.update, normalizer);
        if (normalized)
          this.emit({ ...normalized, agentId: launch.agentId } as DriverEvent);
        if (own) this.afterUpdate(launch.agentId, entry, params.update);
      },
      // Full access preserves automatic approval; restricted sessions wait for the user.
      requestPermission: async (params) => {
        if (
          settledExit ||
          this.live.get(launch.agentId)?.stopping ||
          this.live.get(launch.agentId)?.cancelling
        )
          return { outcome: { outcome: "cancelled" } };
        if (engine.fullAccess.kind === "approval")
          return this.permissions.ask(launch.agentId, params);
        const allow =
          params.options.find((o) => o.kind === "allow_once") ??
          params.options.find((o) => o.kind === "allow_always");
        if (!allow) {
          this.opts.logger.warn(
            {
              agentId: launch.agentId,
              options: params.options.map((o) => o.kind),
            },
            "permission request had no allow option; cancelling"
          );
          return { outcome: { outcome: "cancelled" } };
        }
        return { outcome: { outcome: "selected", optionId: allow.optionId } };
      },
    };
    if (!child.stdin || !child.stdout) {
      signalChild(child, "SIGKILL", this.opts.ownership);
      throw new Error("Agent connection failed: child has no stdio pipes");
    }
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout)
    );
    const backgroundWork = new BackgroundWorkRegistry();
    let backgroundSupported = false;
    let backgroundReady = false;
    const pendingBackground: BackgroundNotification[] = [];
    const receiveBackground = (notification: BackgroundNotification) => {
      if (!backgroundReady) {
        if (pendingBackground.length < 200)
          pendingBackground.push(notification);
        else backgroundWork.invalidate();
        return;
      }
      const entry = this.live.get(launch.agentId);
      if (
        !entry ||
        entry.conn !== conn ||
        notification.sessionId !== entry.sessionId ||
        !backgroundSupported ||
        (engine.id !== "claude" && engine.id !== "codex")
      )
        return;
      backgroundWork.apply(notification.update);
    };
    const conn = new acp.ClientSideConnection(
      () => client,
      sessionEventIngress(
        backgroundIngress(stream, receiveBackground, () =>
          this.opts.logger.warn(
            { agentId: launch.agentId },
            "Rejected malformed background lifecycle notification"
          )
        ),
        normalizer,
        (notification) => client.sessionUpdate(notification),
        (snapshot) => {
          if (!supportsQuota) return;
          quota.update(snapshot);
          publishIdleQuota();
        }
      )
    );

    const meta = {
      ...(launch.systemPromptAppend
        ? { systemPrompt: { append: launch.systemPromptAppend } }
        : {}),
      ...(engine.id === "claude" &&
      (engine.fullAccess.kind === "approval" ||
        launch.effort != null ||
        launch.model != null)
        ? {
            claudeCode: {
              options: {
                ...(engine.fullAccess.kind === "approval"
                  ? { allowDangerouslySkipPermissions: false }
                  : {}),
                // The bundled adapter forwards SDK options; the SDK emits
                // --effort <level> when creating the Claude CLI process.
                ...(launch.effort != null ? { effort: launch.effort } : {}),
                ...(launch.model != null ? { model: launch.model } : {}),
              },
            },
          }
        : {}),
    };
    const sessionMeta = Object.keys(meta).length ? { _meta: meta } : {};
    let mcpInventorySupported = false;
    let supportsImages = false;
    let steeringSupported = false;
    let pickupReceiptsSupported = false;
    let promptReceiptsSupported = false;
    const sessionCapabilities = unstableSessionCapabilities();
    let initializing = true;
    let abandoned = false;
    // The handshake request in flight, so a timeout can name where it stalled.
    let handshakeStep = { method: "initialize", since: Date.now() };
    const enterStep = (method: string) => {
      handshakeStep = { method, since: Date.now() };
    };
    const handshake = (async () => {
      const initialized = await conn.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          ...(sessionCapabilities ? { session: sessionCapabilities } : {}),
          ...(engine.subagentTranscripts ||
          engine.id === "claude" ||
          engine.id === "codex"
            ? {
                _meta: {
                  ...(engine.subagentTranscripts
                    ? { "subagent-transcript": true }
                    : {}),
                  ...(engine.id === "claude" || engine.id === "codex"
                    ? backgroundCapability(engine.id)
                    : {}),
                },
              }
            : {}),
        },
      });
      if (abandoned) throw new Error("Startup attempt abandoned");
      signal.throwIfAborted();
      const bundled =
        BUNDLED_ADAPTERS[engine.id as keyof typeof BUNDLED_ADAPTERS];
      const info = initialized.agentInfo ?? bundled;
      this.identities.set(launch.agentId, {
        eventsVersion: SESSION_EVENTS_VERSION,
        adapter: info
          ? {
              name: info.name,
              version: info.version,
              patched: !!bundled,
              tested: TESTED_ADAPTERS.includes(`${info.name}@${info.version}`),
            }
          : null,
        engineProtocol: { name: "acp", version: initialized.protocolVersion },
      });
      normalizer.adapter = this.identities.get(launch.agentId)?.adapter ?? null;
      initializing = false;
      const capabilities = initialized.agentCapabilities;
      supportsQuota =
        !!capabilities && "quota" in capabilities && capabilities.quota != null;
      supportsImages =
        initialized.agentCapabilities?.promptCapabilities?.image === true;
      backgroundSupported =
        (engine.id === "claude" || engine.id === "codex") &&
        supportsBackground(initialized._meta);
      backgroundWork.setSupported(backgroundSupported);
      const inventory = initialized._meta?.["dispatch/mcpInventory"];
      mcpInventorySupported =
        !!inventory &&
        typeof inventory === "object" &&
        (inventory as { version?: unknown }).version === 1;
      const steering = initialized._meta?.steering;
      const receipts = initialized._meta?.["dispatch/steering"];
      pickupReceiptsSupported =
        !!receipts &&
        typeof receipts === "object" &&
        (receipts as { pickupReceipts?: unknown }).pickupReceipts === true;
      promptReceiptsSupported =
        !!receipts &&
        typeof receipts === "object" &&
        (receipts as { promptReceipts?: unknown }).promptReceipts === true;
      // Antigravity documents mid-turn prompts as steering and advertises
      // nothing for it; see steerByPrompt for the traced protocol.
      steeringSupported =
        engine.id === "antigravity" ||
        (!!steering &&
          typeof steering === "object" &&
          (steering as { supported?: unknown }).supported === true);
      const { mcp } = launch;
      const mcpServers: acp.McpServer[] = mcp
        ? [
            {
              type: "http",
              name: mcp.name,
              url: mcp.url,
              headers: [
                { name: "Authorization", value: `Bearer ${mcp.token}` },
              ],
            },
          ]
        : [];
      let modes: acp.SessionModeState | null | undefined;
      const nativeLabel =
        engine.id === "antigravity"
          ? "Antigravity"
          : engine.id === "opencode"
            ? "OpenCode"
            : null;
      let session: { sessionId: string; resumed: boolean } | null = null;
      if (launch.sessionId) {
        try {
          // session/resume, not session/load: load replays the history as
          // updates and the recorder would write every turn again.
          enterStep("session/resume");
          const resumed = await conn.resumeSession({
            sessionId: launch.sessionId,
            cwd: launch.cwd,
            mcpServers,
            ...sessionMeta,
          });
          modes = resumed.modes;
          config.options = resumed.configOptions ?? config.options;
          session = { sessionId: launch.sessionId, resumed: true };
        } catch (err) {
          const { code, data } = (err ?? {}) as {
            code?: number;
            data?: { reason?: unknown };
          };
          const reason = data?.reason;
          // A stored session can exist but be unavailable to this writer or
          // provider. Starting fresh would silently sever its history.
          if (
            code === -32000 ||
            code === -32003 ||
            reason === "thread_active_writer" ||
            reason === "model_provider_mismatch" ||
            reason === "model_provider_not_configured" ||
            reason === "model_provider_policy_conflict"
          )
            throw err;
          if (nativeLabel) {
            throw new Error(
              `${nativeLabel} could not resume the saved session. Retry to keep its context, or create a new agent to start fresh. ${describeRpcError(err, engine.id).message}`,
              { cause: err }
            );
          }
          // The engine no longer has the session (home cleared, store
          // pruned, or an earlier start died after the id was recorded). A
          // fresh session beats an agent that can never start again.
          this.opts.logger.warn(
            { err, agentId: launch.agentId, sessionId: launch.sessionId },
            "the engine could not resume the stored session; starting a new one"
          );
        }
      }
      if (!session) {
        enterStep("session/new");
        const res = await conn.newSession({
          cwd: launch.cwd,
          mcpServers,
          ...sessionMeta,
        });
        modes = res.modes;
        config.options = res.configOptions ?? config.options;
        session = { sessionId: res.sessionId, resumed: false };
      }
      if (engine.id === "opencode" && launch.model) {
        const model = config.options.find(
          (option) =>
            option.type === "select" &&
            (option.category === "model" || option.id === "model")
        );
        const message = `OpenCode could not apply model "${launch.model}". Check the models configured for this workspace.`;
        if (!model) throw new Error(message);
        if (model.currentValue !== launch.model) {
          try {
            enterStep("session/set_config_option");
            const result = await conn.setSessionConfigOption({
              sessionId: session.sessionId,
              configId: model.id,
              value: launch.model,
            });
            config.options = result.configOptions ?? config.options;
          } catch (err) {
            throw new Error(
              `${message} ${describeRpcError(err, engine.id).message}`,
              { cause: err }
            );
          }
          if (
            config.options.find((option) => option.id === model.id)
              ?.currentValue !== launch.model
          ) {
            throw new Error(message);
          }
        }
      }
      // OpenCode modes select agents (build/plan), not approval policies.
      // Its permission policy is configured in the engine environment.
      if (engine.fullAccess.kind === "approval" && engine.id !== "opencode") {
        // Override saved/user default modes before accepting any prompt, including on resume.
        // Failure must fail startup, never silently run with broader permissions.
        if (
          engine.id === "antigravity" &&
          !modes?.availableModes.some((mode) => mode.id === "default")
        ) {
          const mode = config.options.find(
            (o) =>
              o.type === "select" &&
              o.category === "mode" &&
              o.options.some((choice) =>
                "options" in choice
                  ? choice.options.some((value) => value.value === "default")
                  : choice.value === "default"
              )
          );
          if (!mode)
            throw new Error(
              "Antigravity does not offer the required default permission mode."
            );
          enterStep("session/set_config_option");
          const result = await conn.setSessionConfigOption({
            sessionId: session.sessionId,
            configId: mode.id,
            value: "default",
          });
          config.options = result.configOptions;
          if (
            config.options.find((o) => o.id === mode.id)?.currentValue !==
            "default"
          ) {
            throw new Error(
              "Antigravity did not apply the default permission mode."
            );
          }
        } else {
          enterStep("session/set_mode");
          await conn.setSessionMode({
            sessionId: session.sessionId,
            modeId: engine.id === "codex" ? "read-only" : "default",
          });
        }
      }
      return session;
    })();

    type Outcome =
      | { ok: true; session: { sessionId: string; resumed: boolean } }
      | { ok: false; reason: string; cause?: unknown };
    let abortStartup!: () => void;
    const aborted = new Promise<Outcome>((resolve) => {
      abortStartup = () =>
        resolve({ ok: false, reason: "Agent startup cancelled" });
      signal.addEventListener("abort", abortStartup, { once: true });
      if (signal.aborted) abortStartup();
    });
    let handshakeTimer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race<Outcome>([
      aborted,
      handshake.then(
        (session) => ({ ok: true, session }),
        (err) => ({
          ok: false,
          reason: describeRpcError(err, engine.id).message,
          cause: err,
        })
      ),
      exited.then((exit) => ({
        ok: false,
        reason: `${describeExit(exit)} during startup`,
      })),
      new Promise<Outcome>((resolve) =>
        (handshakeTimer = setTimeout(
          () =>
            resolve({
              ok: false,
              reason: `the engine did not complete the ACP handshake within ${HANDSHAKE_TIMEOUT_MS / 1000}s (no reply to ${handshakeStep.method} after ${((Date.now() - handshakeStep.since) / 1000).toFixed(1)}s)`,
            }),
          HANDSHAKE_TIMEOUT_MS
        )).unref?.()
      ),
    ]);
    clearTimeout(handshakeTimer);
    signal.removeEventListener("abort", abortStartup);
    signal.removeEventListener("abort", killOnAbort);
    if (!outcome.ok) {
      abandoned = true;
      handshake.catch(() => {});
      signalChild(child, "SIGKILL", this.opts.ownership);
      // A spawn failure aborts the handshake too, and that rejection can win
      // the race; the child's own exit reason is the useful one.
      const reason = signal.aborted
        ? "Agent startup cancelled"
        : settledExit
          ? `${describeExit(settledExit)} during startup`
          : outcome.reason;
      const tail = stderrTail.length ? `\n${stderrTail.join("\n")}` : "";
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      // Never overlap attempts if a child cannot be reaped.
      const reaped = await Promise.race([
        exited.then(() => true),
        delay(TEARDOWN_STEP_MS).then(() => false),
      ]);
      const message = `Agent connection failed: ${reason}${tail}`;
      if (
        reaped &&
        initializing &&
        !signal.aborted &&
        engine.id === "codex" &&
        isCodexSqliteInitializationExit(outcome.reason)
      ) {
        throw new InitializationExit(message, { cause: outcome.cause });
      }
      throw new Error(message, { cause: outcome.cause });
    }

    const entry: Live = {
      quota,
      supportsQuota,
      supportsImages,
      mcpInventorySupported,
      backgroundWork,
      steeringSupported,
      steeringVia: engine.id === "antigravity" ? "prompt" : "extension",
      turnRequest: null,
      pickupReceiptsSupported,
      promptReceiptsSupported,
      steeringReceipts: new Map(),
      turnOpen: false,
      steering: Promise.resolve(),
      engine: engine.id,
      child,
      conn,
      sessionId: outcome.session.sessionId,
      startedAt: new Date().toISOString(),
      firstPromptAppend: launch.firstPromptAppend ?? null,
      exited,
      stopping: false,
      cancelling: false,
      config,
      commands,
      prompting: false,
      selfTurn: null,
      toolCalls: new Set(),
      promptTurns: new Map(),
    };
    this.live.set(launch.agentId, entry);
    publishIdleQuota();
    backgroundReady = true;
    for (const notification of pendingBackground.splice(0))
      receiveBackground(notification);
    this.emit({
      type: "settings",
      agentId: launch.agentId,
      settings: normalizeSettings(config.options),
      source: "engine",
    });
    void exited.then((exit) => {
      if (this.live.get(launch.agentId) === entry) {
        this.live.delete(launch.agentId);
      }
      // The exit settles whatever turn was open, a self-started one included.
      const self = entry.selfTurn;
      entry.selfTurn = null;
      if (self?.timer) clearTimeout(self.timer);
      self?.resolve();
      this.emit({
        type: "exit",
        agentId: launch.agentId,
        code: exit.code,
        signal: exit.signal,
        stderrTail: stderrTail.join("\n"),
        expected: entry.stopping,
      });
    });
    this.opts.logger.info(
      {
        agentId: launch.agentId,
        sessionId: entry.sessionId,
        resumed: outcome.session.resumed,
      },
      "acp session ready"
    );
    return outcome.session;
  }

  getSessionIdentity(agentId: string): SessionIdentity {
    return (
      this.identities.get(agentId) ?? {
        eventsVersion: SESSION_EVENTS_VERSION,
        adapter: null,
        engineProtocol: null,
      }
    );
  }

  getConfigOptions(agentId: string): SessionSetting[] | null {
    const options = this.live.get(agentId)?.config.options;
    return options ? normalizeSettings(options) : null;
  }

  getSessionStartedAt(agentId: string): string | null {
    return this.live.get(agentId)?.startedAt ?? null;
  }

  getCommands(agentId: string): SessionCommand[] | null {
    const commands = this.live.get(agentId)?.commands.list;
    return commands ? normalizeCommands(commands) : null;
  }

  getPermissions(agentId: string): AgentPermissionRequest[] {
    return this.permissions.list(agentId);
  }

  supportsMcpInventory(agentId: string): boolean {
    return this.live.get(agentId)?.mcpInventorySupported ?? false;
  }

  isBackgroundIdle(agentId: string): boolean {
    return this.live.get(agentId)?.backgroundWork.isIdle() === true;
  }

  getBackgroundWork(agentId: string): BackgroundSnapshot {
    return (
      this.live.get(agentId)?.backgroundWork.snapshot() ?? {
        status: "offline",
        items: [],
      }
    );
  }

  async getMcpInventory(agentId: string): Promise<AgentMcpInventoryResponse> {
    const entry = this.live.get(agentId);
    const result = (
      status: AgentMcpInventoryResponse["status"],
      inventory: AgentMcpInventoryResponse["inventory"] = null
    ): AgentMcpInventoryResponse => ({ agentId, status, inventory });
    if (!entry || entry.stopping) return result("offline");
    if (!entry.mcpInventorySupported) {
      const response = result("unsupported");
      const engine = entry.engine;
      return engine === "antigravity" || engine === "opencode"
        ? { ...response, unsupportedEngine: engine }
        : response;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!entry.inventoryRead) {
        const read = entry.conn.extMethod("_dispatch/mcpInventory", {
          sessionId: entry.sessionId,
        });
        entry.inventoryRead = read;
        const clear = () => {
          if (entry.inventoryRead === read) entry.inventoryRead = undefined;
        };
        void read.then(clear, clear);
      }
      const data = await Promise.race([
        entry.inventoryRead,
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), 8000);
        }),
      ]);
      if (this.live.get(agentId) !== entry || entry.stopping)
        return result("offline");
      if (data === "timeout") return result("timeout");
      return result("ok", parseMcpInventory(data));
    } catch {
      return result("unavailable");
    } finally {
      clearTimeout(timer);
    }
  }

  hasEngineInitiatedTurn(agentId: string): boolean {
    return Boolean(this.live.get(agentId)?.selfTurn);
  }

  supportsSteering(agentId: string): boolean {
    return this.live.get(agentId)?.steeringSupported ?? false;
  }

  private emitPickup(agentId: string, entry: Live, receiptId: string): void {
    const receipt = entry.steeringReceipts.get(receiptId);
    if (!receipt?.accepted || !receipt.pickedUpAt) return;
    entry.steeringReceipts.delete(receiptId);
    this.emit({
      type: "steering_picked_up",
      agentId,
      receiptId,
      source: receipt.source,
      at: receipt.pickedUpAt,
    });
  }

  /** A declined steer consumes nothing; the host still owns the next prompt. */
  steer(
    agentId: string,
    text: string,
    source?: CallerSource
  ): Promise<"injected" | "promptRequired"> {
    const entry = this.require(agentId);
    const request = entry.steering
      .catch(() => {})
      .then(async () => {
        if (!entry.steeringSupported || !entry.turnOpen || entry.cancelling)
          return "promptRequired" as const;
        if (entry.steeringVia === "prompt")
          return this.steerByPrompt(agentId, entry, text, source);
        const receiptId = entry.pickupReceiptsSupported
          ? crypto.randomUUID()
          : undefined;
        if (receiptId)
          entry.steeringReceipts.set(receiptId, { source, accepted: false });
        let result: Record<string, unknown>;
        try {
          result = await entry.conn.extMethod("_session/steering", {
            sessionId: entry.sessionId,
            prompt: [{ type: "text", text }],
            _meta: {
              steering: { idleBehavior: "promptRequired" },
              ...(receiptId ? { "dispatch/steering": { id: receiptId } } : {}),
            },
          });
        } catch (error) {
          if (receiptId) entry.steeringReceipts.delete(receiptId);
          throw error;
        }
        if (result.outcome !== "injected" && receiptId)
          entry.steeringReceipts.delete(receiptId);
        if (result.outcome === "promptRequired")
          return "promptRequired" as const;
        if (result.outcome !== "injected") {
          throw new Error(
            `The agent did not confirm steering (${String(result.outcome)}).`
          );
        }
        this.emit({
          type: "steered",
          agentId,
          text,
          ...(source !== undefined ? { source } : {}),
          ...(receiptId ? { receiptId, at: new Date().toISOString() } : {}),
        });
        if (receiptId) {
          const receipt = entry.steeringReceipts.get(receiptId);
          if (receipt) receipt.accepted = true;
          this.emitPickup(agentId, entry, receiptId);
        }
        return "injected" as const;
      });
    entry.steering = request;
    return request;
  }

  /**
   * Antigravity (`agy acp`, traced on 1.5.21): a `session/prompt` sent while
   * a turn runs joins that turn. The engine answers the request in flight
   * at once with `end_turn` and no usage, and the newest request carries the
   * rest of the turn: its output, its stop reason and the turn's usage. A
   * follow-up that lands after the engine already answered runs as a turn
   * of its own, which this one absorbs; either way it is handled once.
   *
   * The engine sends nothing that names the follow-up when the model reads
   * it, and does not advertise our receipt extension, so this never
   * claims a pickup. The previous request answering is the handoff: until
   * then the follow-up is not known to be in. A follow-up the engine refuses
   * before that is declined and goes out as the next ordinary turn. If the
   * previous request fails instead, the follow-up's own request decides: an
   * answer means the engine took it, a failure fails it (it may have reached
   * the engine, so it is never resent).
   */
  private async steerByPrompt(
    agentId: string,
    entry: Live,
    text: string,
    source?: CallerSource
  ): Promise<"injected" | "promptRequired"> {
    const previous = entry.turnRequest;
    if (!previous) return "promptRequired";
    const request = entry.conn.prompt({
      sessionId: entry.sessionId,
      prompt: [{ type: "text", text }],
    });
    // prompt() owns the outcome once this is the tail; never leave it unhandled.
    request.catch(() => {});
    entry.turnRequest = request;
    const own = request.then(
      () => "handoff" as const,
      (error: unknown) => ({ error })
    );
    const exited = entry.exited.then(() => "exited" as const);
    const first = await Promise.race([
      previous.then(
        () => "handoff" as const,
        () => "failed" as const
      ),
      own,
      exited,
    ]);
    // A request may have reached the engine; the caller must not resend it.
    const exitedError = () =>
      new Error("the agent exited before the steering prompt was taken");
    if (first === "exited") throw exitedError();
    if (first === "failed") {
      // The turn failed under the follow-up. prompt() follows the tail on
      // to this request, whose own answer settles the turn.
      const outcome = await Promise.race([own, exited]);
      if (outcome === "exited") throw exitedError();
      if (outcome !== "handoff") {
        throw new Error(
          `The turn failed before the agent took this message: ${describeRpcError(outcome.error, entry.engine).message}`
        );
      }
    } else if (first !== "handoff") {
      if (entry.turnRequest === request) entry.turnRequest = previous;
      this.opts.logger.warn(
        {
          agentId,
          error: describeRpcError(first.error, entry.engine).message,
        },
        "engine refused a mid-turn prompt; queuing it for the next turn"
      );
      return "promptRequired";
    }
    this.emit({
      type: "steered",
      agentId,
      text,
      ...(source !== undefined ? { source } : {}),
    });
    return "injected";
  }

  answerPermission(
    agentId: string,
    requestId: string,
    optionId: string | null
  ): void {
    this.permissions.answer(agentId, requestId, optionId);
  }

  async setConfigOption(
    agentId: string,
    configId: string,
    value: string
  ): Promise<SessionSetting[]> {
    const entry = this.require(agentId);
    try {
      const res = await entry.conn.setSessionConfigOption({
        sessionId: entry.sessionId,
        configId,
        value,
      });
      entry.config.options = res.configOptions ?? entry.config.options;
      this.emit({
        type: "settings",
        agentId,
        settings: normalizeSettings(entry.config.options),
        source: "engine",
      });
      return normalizeSettings(entry.config.options);
    } catch (err) {
      throw new Error(describeRpcError(err, entry.engine).message, {
        cause: err,
      });
    }
  }

  /**
   * Runs one turn; resolves when the agent settles it.
   *
   * `onAccepted` runs once the child is live and the request has been
   * handed to it. Nothing before that point reached the engine, so a
   * caller that records a prompt as delivered has to wait for this rather
   * than for the turn being queued.
   */
  async prompt(
    agentId: string,
    text: string,
    onAccepted?: () => void,
    source?: CallerSource,
    images?: PromptImage[]
  ): Promise<void> {
    const entry = this.require(agentId);
    // The engine runs its own turn and this prompt one after the other; so
    // does the stream, or the rest of that turn would land in this one.
    while (entry.selfTurn) await entry.selfTurn.done;
    if (this.live.get(agentId) !== entry)
      throw new Error("the agent exited before the turn started");
    entry.prompting = true;
    entry.promptTurns.clear();
    entry.cancelling = false;
    entry.turnOpen = true;
    const model = this.currentModel(entry);
    this.emit({
      type: "turn",
      agentId,
      state: "started",
      origin: "prompt",
      text,
      ...(source !== undefined ? { source } : {}),
      ...(model ? { model } : {}),
      sessionId: entry.sessionId,
    });
    // A child that exits mid-turn never answers the request; the pending
    // call would hang and hold the agent's turn slot for ever.
    let exited = false;
    const gone = entry.exited.then(() => {
      exited = true;
      throw new Error("the agent exited before the turn settled");
    });
    try {
      // ACP adapters recognize commands from the first text block and may
      // handle them without a model turn. Preserve raw slash prompts, and
      // keep the guidance for the next ordinary prompt instead of consuming
      // it on a command. Do not depend on the command list arriving first.
      const guidance = text.trimStart().startsWith("/")
        ? null
        : entry.firstPromptAppend;
      const imageBlocks = entry.supportsImages
        ? await Promise.race([
            readPromptImages(images ?? [], this.opts.logger),
            gone,
          ])
        : [];
      if (entry.cancelling || entry.stopping)
        throw new Error("The turn was cancelled before delivery.");
      const receiptId =
        entry.promptReceiptsSupported && !text.trimStart().startsWith("/")
          ? crypto.randomUUID()
          : undefined;
      if (receiptId)
        entry.steeringReceipts.set(receiptId, { source, accepted: false });
      const sent: Promise<acp.PromptResponse> = entry.conn.prompt({
        sessionId: entry.sessionId,
        ...(receiptId
          ? { _meta: { "dispatch/steering": { id: receiptId } } }
          : {}),
        prompt: [
          ...(guidance ? [{ type: "text" as const, text: guidance }] : []),
          { type: "text", text },
          ...imageBlocks,
        ],
      });
      if (receiptId) {
        this.emit({
          type: "prompt_delivered",
          agentId,
          receiptId,
          source,
          at: new Date().toISOString(),
        });
        const receipt = entry.steeringReceipts.get(receiptId);
        if (receipt) receipt.accepted = true;
        this.emitPickup(agentId, entry, receiptId);
      }
      entry.turnRequest = sent;
      onAccepted?.();
      // Each follow-up steered in by prompt takes over the turn; it settles
      // with the last of them, even when an earlier request failed under it.
      let current = sent;
      let res: acp.PromptResponse | undefined;
      let usage: DriverUsage | undefined;
      for (;;) {
        try {
          res = await Promise.race([current, gone]);
          usage = addUsage(usage, res.usage ?? undefined);
        } catch (err) {
          if (exited || !entry.turnRequest || entry.turnRequest === current)
            throw err;
          res = undefined;
        }
        if (!entry.turnRequest || entry.turnRequest === current) break;
        current = entry.turnRequest;
      }
      entry.turnRequest = null;
      if (!res) throw new Error("the turn ended without an answer");
      // A rejected prompt may never have entered the engine's history. Keep
      // launch context pending until a prompt succeeds so a retry gets it too.
      if (guidance) entry.firstPromptAppend = null;
      entry.turnOpen = false;
      await entry.steering.catch(() => {});
      entry.steeringReceipts.clear();
      this.emit({
        type: "turn",
        agentId,
        state: "settled",
        stopReason: res.stopReason,
        ...entry.quota.takeChange(),
        ...(usage ? { usage: normalizeUsage(usage) } : {}),
      });
      this.promptSettled(agentId, entry, promptTurnIdOf(res));
    } catch (err) {
      entry.turnOpen = false;
      entry.turnRequest = null;
      await entry.steering.catch(() => {});
      entry.steeringReceipts.clear();
      const { message, errorKind } = describeRpcError(err, entry.engine);
      const resetsAt =
        errorKind === "-32003" && !exited
          ? await entry.quota.resetForError(
              (err as { data?: unknown }).data,
              entry.supportsQuota ? entry.conn : undefined
            )
          : undefined;
      // The exit event already settled the turn row; a second settle would
      // only add a duplicate status line.
      if (!exited) {
        this.emit({
          type: "turn",
          agentId,
          state: "settled",
          error: message,
          ...entry.quota.takeChange(),
          ...(errorKind === "-32003" &&
            (entry.engine === "claude" || entry.engine === "codex") && {
              quotaRejectedAt: new Date().toISOString(),
            }),
          ...(resetsAt && { resetsAt }),
          ...(errorKind
            ? { errorKind: mapErrorKind(errorKind), engineErrorCode: errorKind }
            : {}),
        });
      }
      this.promptSettled(agentId, entry);
      throw new Error(message, { cause: err });
    } finally {
      this.permissions.cancel(agentId);
    }
  }

  async cancel(agentId: string): Promise<void> {
    const entry = this.require(agentId);
    entry.cancelling = true;
    this.permissions.cancel(agentId);
    const self = entry.selfTurn;
    if (self && !entry.prompting) {
      // The engine still ends the turn its own way; if it goes quiet first,
      // the watchdog settles it as stopped.
      self.cancelled = true;
      this.armSelfTurn(agentId, entry);
    }
    await entry.conn.cancel({ sessionId: entry.sessionId });
  }

  /** The model a turn runs on, as the engine publishes it now. */
  private currentModel(entry: Live): string | null {
    // A model switched mid-session must not relabel the turns before it.
    const modelOption = entry.config.options.find(
      (o) => o.id === "model" || o.category === "model"
    );
    return modelOption && modelOption.type === "select"
      ? String(modelOption.currentValue)
      : null;
  }

  private promptSettled(
    agentId: string,
    entry: Live,
    promptTurnId?: string
  ): void {
    entry.prompting = false;
    // The adapter names the turn the prompt ran as. Without that (a failed
    // prompt, an unpatched adapter) the first turn to start was the prompt's.
    const [first] = entry.promptTurns.keys();
    const own = promptTurnId ?? first;
    const running = [...entry.promptTurns]
      .filter(([turnId, completed]) => !completed && turnId !== own)
      .map(([turnId]) => turnId);
    entry.promptTurns.clear();
    const pending = running.at(-1);
    if (pending && this.live.get(agentId) === entry)
      this.openSelfTurn(agentId, entry, pending);
  }

  /**
   * Engines start turns of their own between prompts: Claude answers a
   * finished background task, a Monitor or a wakeup; Codex continues an
   * active goal. Such a turn opens on its first piece of work. Claude marks
   * no start, so that is its first content while no prompt runs; content
   * after a prompt's response is new work, because the adapter ends the
   * prompt's turn with its tagged usage before responding. Codex says when
   * its turns start (our adapter patch), and its prompt's tail can
   * trail the response, so only that marker opens one.
   */
  private beforeUpdate(agentId: string, entry: Live, update: DriverUpdate) {
    const marker = codexTurnMarker(update);
    if (marker && entry.prompting) {
      // Which of these was the prompt's is settled when its response names it.
      if (marker.state === "completed")
        entry.promptTurns.set(marker.turnId, true);
      else if (!entry.promptTurns.has(marker.turnId))
        entry.promptTurns.set(marker.turnId, false);
      return;
    }
    if (marker?.state === "started") {
      if (!entry.selfTurn) this.openSelfTurn(agentId, entry, marker.turnId);
      return;
    }
    const isNewTool =
      update.sessionUpdate === "tool_call" &&
      !entry.toolCalls.has(update.toolCallId);
    if (update.sessionUpdate === "tool_call") {
      entry.toolCalls.add(update.toolCallId);
      if (entry.toolCalls.size > TOOL_CALLS_REMEMBERED) {
        const [oldest] = entry.toolCalls;
        if (oldest !== undefined) entry.toolCalls.delete(oldest);
      }
    }
    if (
      entry.engine === "claude" &&
      !entry.prompting &&
      !entry.selfTurn &&
      CONTENT_UPDATES.has(update.sessionUpdate) &&
      (update.sessionUpdate !== "tool_call" || isNewTool)
    ) {
      this.openSelfTurn(agentId, entry);
    }
  }

  private afterUpdate(agentId: string, entry: Live, update: DriverUpdate) {
    const self = entry.selfTurn;
    if (!self || entry.prompting) return;
    if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      if (update.status === "pending" || update.status === "in_progress")
        self.running.add(update.toolCallId);
      else if (update.status) self.running.delete(update.toolCallId);
    }
    const marker = codexTurnMarker(update);
    if (marker?.state === "completed") {
      if (marker.turnId !== self.turnId) return;
      this.settleSelfTurn(
        agentId,
        entry,
        self.cancelled || marker.status === "interrupted"
          ? "cancelled"
          : "end_turn",
        marker.status === "failed"
          ? (marker.error ?? "the engine failed the turn")
          : undefined
      );
      return;
    }
    if (entry.engine === "claude" && isClaudeResultUsage(update)) {
      this.settleSelfTurn(
        agentId,
        entry,
        self.cancelled ? "cancelled" : "end_turn"
      );
      return;
    }
    this.armSelfTurn(agentId, entry);
  }

  private openSelfTurn(agentId: string, entry: Live, turnId?: string): void {
    let resolve!: () => void;
    const done = new Promise<void>((r) => (resolve = r));
    entry.selfTurn = {
      ...(turnId ? { turnId } : {}),
      cancelled: false,
      running: new Set(),
      timer: null,
      done,
      resolve,
    };
    // A Stop meant for an earlier turn does not refuse this one's requests.
    entry.cancelling = false;
    const model = this.currentModel(entry);
    this.emit({
      type: "turn",
      agentId,
      state: "started",
      text: SELF_STARTED_TEXT,
      origin: "engine",
      ...(model ? { model } : {}),
      sessionId: entry.sessionId,
    });
    this.armSelfTurn(agentId, entry);
  }

  /** (Re)start the watchdog of the open self-started turn. */
  private armSelfTurn(agentId: string, entry: Live): void {
    const self = entry.selfTurn;
    if (!self) return;
    if (self.timer) clearTimeout(self.timer);
    const quiet = self.cancelled
      ? (this.opts.selfTurnQuietMs?.cancelled ?? SELF_TURN_CANCEL_QUIET_MS)
      : (this.opts.selfTurnQuietMs?.quiet ?? SELF_TURN_QUIET_MS);
    self.timer = setTimeout(() => {
      if (entry.selfTurn !== self) return;
      if (self.running.size && !self.cancelled) {
        this.armSelfTurn(agentId, entry);
        return;
      }
      this.opts.logger.warn(
        { agentId, cancelled: self.cancelled },
        "self-started turn went quiet without an end signal; settling it"
      );
      this.settleSelfTurn(
        agentId,
        entry,
        self.cancelled ? "cancelled" : "end_turn"
      );
    }, quiet);
    self.timer.unref?.();
  }

  private settleSelfTurn(
    agentId: string,
    entry: Live,
    stopReason: acp.StopReason,
    error?: string
  ): void {
    const self = entry.selfTurn;
    if (!self) return;
    entry.selfTurn = null;
    if (self.timer) clearTimeout(self.timer);
    this.permissions.cancel(agentId);
    this.emit({
      type: "turn",
      agentId,
      state: "settled",
      stopReason,
      ...entry.quota.takeChange(),
      ...(error ? { error } : {}),
    });
    self.resolve();
  }

  /** Close the session, then walk stdin EOF, SIGTERM, SIGKILL until exit. */
  async stop(agentId: string): Promise<void> {
    this.starting.get(agentId)?.abort();
    const entry = this.live.get(agentId);
    if (!entry) return;
    entry.stopping = true;
    this.permissions.cancel(agentId);
    try {
      await Promise.race([
        entry.conn.closeSession({ sessionId: entry.sessionId }),
        new Promise((resolve) => setTimeout(resolve, TEARDOWN_STEP_MS)),
      ]);
    } catch (err) {
      this.opts.logger.debug(
        { err, agentId },
        "acp session close failed; continuing teardown"
      );
    }
    const exitedWithin = (ms: number) =>
      Promise.race([
        entry.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
      ]);
    entry.child.stdin?.end();
    if (!(await exitedWithin(TEARDOWN_STEP_MS)))
      signalChild(entry.child, "SIGTERM", this.opts.ownership);
    if (!(await exitedWithin(TEARDOWN_STEP_MS)))
      signalChild(entry.child, "SIGKILL", this.opts.ownership);
    await entry.exited;
    const marker = ownedChildren.get(entry.child);
    if (marker) this.opts.ownership.killOwnedProcesses(marker);
    this.live.delete(agentId);
  }

  /**
   * SIGKILL every child still live and forget it, without waiting for an
   * exit. The last step of a bounded shutdown: an engine child holds
   * full-access permissions and a live MCP token, the installed service unit
   * uses KillMode=process, and the caller is about to call process.exit(),
   * which would drop a kill the ladder had only just started. Synchronous on
   * purpose, so no await can be cut short between the signal and the exit.
   */
  killAll(): string[] {
    for (const controller of this.starting.values()) controller.abort();
    const killed: string[] = [];
    for (const [agentId, entry] of this.live) {
      this.permissions.cancel(agentId);
      try {
        signalChild(entry.child, "SIGKILL", this.opts.ownership);
        killed.push(agentId);
      } catch (err) {
        this.opts.logger.warn(
          { err, agentId },
          "acp child could not be killed at shutdown"
        );
      }
    }
    this.live.clear();
    return killed;
  }

  private emit(event: DriverEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        this.opts.logger.warn({ err }, "acp driver listener threw");
      }
    }
  }

  private require(agentId: string): Live {
    const entry = this.live.get(agentId);
    if (!entry) throw new Error(`the agent is not running for ${agentId}`);
    return entry;
  }
}
