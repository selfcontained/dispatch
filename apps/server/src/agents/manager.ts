import { AsyncLocalStorage } from "node:async_hooks";
import { waitForArchiveStop } from "./archive-stop-wait.js";
import {
  applied,
  displayPath,
  pathFromWire,
  RunnerCallError,
  sessionFromWire,
  sessionToWire,
  sameRunner,
  type Req,
  type Res,
  type Placement,
  type SessionSetting,
  type SessionQuota,
  type SessionCommand,
} from "@dispatch/runner-protocol/contract";

import {
  checkoutRunners,
  runnerDirectory,
  supportsDirectory,
} from "../runners/host.js";

import {
  defaultRunnerPlacement,
  isOnRunner,
  placementFromRow,
  runnerIdForPlacement,
} from "../runners/host.js";
import { requestCheckoutCommand } from "./checkout-commands.js";
import { REPO_TOOL_MANIFEST_PATH } from "../shared/mcp/repo-tools.js";
import { isPromptImageMimeType } from "./acp/prompt-source.js";
import { getSessionFile, putSessionFile } from "../files/session-file.js";
import { readAgentView } from "./checkout-runner.js";
import {
  agentComparisonBase,
  type ComparisonBaseAgent,
  type ComparisonUse,
} from "./effective-base.js";
import type { CheckoutView } from "@dispatch/runner-protocol";
import {
  namingContext,
  nameNewSession,
  persistSessionName,
} from "./session-naming.js";
import { AttentionHistory } from "../notifications/attention-history.js";
import { matchProjectIdentity } from "../projects/matching.js";
import {
  attentionPreview,
  usageLimitLabel,
  type AgentArchivePreview,
  type AgentSpeed,
  type Effort,
  type FileDiffResponse,
} from "@dispatch/shared";
import type { BlockLaunchFailure } from "@dispatch/shared";
import { launchFailureMessage, launchFailureOf } from "./launch-failure.js";
import { validateAgentEffort } from "../shared/agent-effort.js";
import { validateAgentSpeed } from "../shared/agent-speed.js";
import { randomUUID } from "node:crypto";
import {
  ensureDeliveryDirectory,
  removeDeliveryDirectory,
} from "../files/session-directories.js";
import path from "node:path";

import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";

import type { AppConfig } from "../config.js";
import {
  createDiagnosticsRecorder,
  type DiagnosticsRecorder,
} from "../diagnostics.js";
import { GitWorktreeError } from "@dispatch/runner-protocol";
import { resolveFilesDir } from "../shared/files.js";
import { agentIconPath, folderIconPath } from "./checkout-icon.js";
import { getActivePersonality } from "../db/personalities.js";
import { errorMessage } from "../shared/lib/error-message.js";
import {
  archiveCheckout,
  beginArchive as beginArchiveImpl,
  executeArchive as executeArchiveImpl,
  previewArchive,
  type ArchiveDeps,
} from "./archive.js";
import {
  ArchiveCleanupRunner,
  type ArchiveCleanupClock,
} from "./archive-cleanup.js";
import type { HistoryArchiveCleanup } from "../routes/activity/history-wire.js";
import {
  archiveRunner,
  retainsPreparationLocator,
  observeArchiveCheckout,
  type ArchiveCheckoutAgent,
} from "./archive-checkout.js";
import {
  AgentError,
  CheckoutStatusUnavailable,
  LifecycleSuperseded,
  LaunchHostStarted,
} from "./errors.js";
import { admitLaunch } from "./launch-admission.js";
import { LaunchGate } from "./launch-gate.js";
import { type AgentEventBus, createAgentEventBus } from "./events.js";
import { runLifecycleHook } from "./lifecycle-hooks.js";
import {
  type SeedFileInput,
  type SeededFile,
  seedInitialFiles,
} from "./file-seed.js";
import {
  RECONNECT_WARNING,
  type Reconciler,
  createReconciler,
} from "./reconciler.js";
import {
  type AgentRuntime,
  type QueuedPromptAction,
  type QueuedPromptControl,
  type RunnerHostIdentity,
  type RunnerHostRecycleHold,
  createAgentRuntime,
} from "./runtime.js";
import {
  buildStartupTurn,
  type ChatLaunchPost,
  shouldSuggestSessionRename,
} from "./launch-guidance.js";
import type { TerminalBackend } from "../terminal/manager.js";
import { terminalBackendFor } from "../runners/host.js";
import {
  prepareLocalWorkspace,
  resumeLocalWorkspace,
  worktreeRefusal,
  type LaunchDirectory,
  type PrepareProgress,
  type PreparedWorkspace,
  type WorktreeRequest,
  launchDirectory,
  localPreparation,
  prepareRecordedWorkspace,
  runnerWorktree,
} from "./workspace-launch.js";
import { createAgentMcpToken, createJobMcpToken } from "../auth.js";

import type { DriverEvent } from "@dispatch/runner-protocol/host";
import {
  recordEngineModels,
  recordEngineEffort,
  recordEngineSpeed,
} from "./engine-models.js";
import { syncTurnUsage } from "./usage-recorder.js";
import type {
  PromptSource,
  PromptOptions,
  PromptImage,
} from "./acp/prompt-source.js";
import { isAcpEngine } from "@dispatch/runner-protocol/host";
import {
  agentStreamDirectory,
  settleWorkspace,
  type WorkspaceProbes,
} from "./workspace-target.js";
import { inspectAgentCheckout, reviewerWorkspace } from "./checkout-runner.js";
import {
  resolveCheckoutIntent,
  CheckoutIntentError,
  pullRequestTarget,
  toLocalWorktreeRequest,
  toRunnerCheckout,
  type PullRequestTarget,
  type ResolvedCheckout,
} from "./checkout-intent.js";
import { RemoteEventInbox, createRemoteEventInbox } from "../runners/host.js";
import {
  type RunnerRepository,
  type LaunchProgress,
  type CheckoutQuery,
  type CheckoutReply,
} from "@dispatch/runner-protocol";
import { repositoryRecord } from "../runners/host.js";
import { WORKTREE_LOCAL_CONFIG_FILES } from "./worktree-local-config-files.js";
import {
  parseRepositoryTarget,
  projectRepositoryUrl,
} from "../runners/host.js";
import {
  RunnerResumeRefused,
  RunnerRevoked,
  RunnerUpdateFenced,
} from "../runners/host.js";
import { isStopDeferred } from "./acp/runtime.js";
import {
  RunnerHostRecycler,
  createRunnerHostRecycler,
  type ConfirmedRunnerUpdate,
  type RunnerHostRecycleProgress,
} from "../runners/host.js";
import {
  RunnerForceSessions,
  createRunnerForceSessions,
} from "../runners/host.js";
import type { HeldLaunch, RunnerUpdateHolds } from "../runners/host.js";
import type { RunnerResumeAgent } from "../update-recovery/resume-receipt.js";

import {
  INTERRUPTED_BY_RESTART,
  STOPPED_ON_REQUEST,
  StreamRecorder,
  type TurnBlocks,
} from "./acp/stream-recorder.js";
import { QUOTA_EXHAUSTED } from "./acp/usage-limit.js";
import { OPEN_INPUT_SQL } from "../chat/store.js";
import { StreamStore } from "./acp/stream-store.js";
import {
  launchPersonaScope,
  personaScopeFor,
} from "../personas/persona-scope.js";
import { resolvePersona } from "../personas/resolve.js";
import {
  PERSONA_CONTEXT_ARG,
  extractPersonaContext,
} from "./acp/persona-context.js";
import { buildSystemPrompt } from "./acp/system-prompt.js";
import type {
  AgentGitContext,
  AgentRecord,
  AgentRole,
  AgentStatus,
  AgentType,
  ArchivePhase,
  AgentEventListener,
  AgentTerminalAccess,
  SetupPhase,
  WorktreeCleanupMode,
  WorktreeStatus,
} from "./types.js";
import { StreamWriteThrottle } from "./stream-write-throttle.js";
import * as telemetry from "./telemetry.js";

export { AgentError } from "./errors.js";
export type {
  AgentEventListener,
  AgentGitContext,
  AgentRecord,
  AgentRole,
  AgentTerminalAccess,
} from "./types.js";

const CODEX_FULL_ACCESS_ARG = "--dangerously-bypass-approvals-and-sandbox";

const ENGINE_LABELS: Record<AgentType, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};
const CLAUDE_FULL_ACCESS_ARG = "--dangerously-skip-permissions";

type WorktreeLocation = "sibling" | "nested";

/** The question or form an attention event is about. */
export type AttentionTarget = {
  streamId: string;
  threadId: string | null;
  blockId: string;
  kind: "question" | "form" | "secret";
};

type CreateAgentInput = {
  placement?: Placement;
  name?: string;
  type?: AgentType;
  role?: AgentRole;
  cwd: string;
  agentArgs?: string[];
  model?: string;
  effort?: Effort | null;
  speed?: AgentSpeed | null;
  fullAccess?: boolean;
  useWorktree?: boolean;
  /**
   * When true (default), create a new branch for the worktree from
   * `baseBranch`. When false, check out `baseBranch` directly without
   * creating a new branch.
   */
  createNewBranch?: boolean;
  worktreeBranch?: string;
  baseBranch?: string;
  /** Open this pull request's source branch (URL or number). */
  pullRequest?: string;
  worktreeLocation?: WorktreeLocation;
  persona?: string;
  /** Existing agents use workspace overrides; UI/templates/jobs use the catalog. */
  personaSource?: "catalog" | "workspace";
  parentAgentId?: string;
  /** Launcher of this agent, recorded even when it is not the parent. */
  launchedByAgentId?: string;
  /**
   * A folder the launcher named, other than its own: a path on the
   * launcher's runner, resolved and checked there as its account (D7). Its
   * placement is the launcher's, whatever the path says.
   */
  launcherFolder?: string;
  personaContext?: string;
  reviewAgentType?: AgentType | null;
  cliSessionId?: string;
  jobRunId?: string;
  initialPrompt?: string;
  /**
   * What the Chat feed shows as the launch context, when it differs from
   * what the CLI receives: `prompt` is the message as the person or launching
   * agent wrote it (the MCP launch path wraps `initialPrompt` in a header the
   * feed should not repeat); `links` are the raw startup URLs. Internal/generated startup prompts are deliberately
   * omitted unless a caller explicitly supplies their user-authored context.
   */
  launchContext?: {
    prompt?: string;
    links?: string[];
  };
  initialFiles?: SeedFileInput[];
  /**
   * Files on this machine that `initialPrompt` names by path (a task's
   * attachments). Each is handed to the session when it starts, and the
   * first turn names the path the agent opens instead.
   */
  startupReferences?: StartupReference[];
  templateId?: string;
  projectId?: string | null;
  /**
   * The launch named `projectId` as its location, as the UI's project
   * choice does: it starts from the project, never the launcher's folder or
   * checkout. A child stays in its parent's project either way.
   */
  fromProject?: boolean;
  repository?: unknown;
};

/** A file on this machine that a launch's first turn names by path. */
export type StartupReference = { source: string; name: string };

/** Retry context belongs only to this controller process; never persisted. */
export type OwnerReviewAttempt = {
  launcherId: string;
  persona: string;
  expectedWorkspace: string;
  attempt: 0 | 1;
  replaces?: string;
};

type CreateAgentOptions = {
  ownerReview?: OwnerReviewAttempt;
  detachLaunch?: boolean;
  /** Trusted shared-checkout launch, never accepted from an HTTP payload. */
  useWorktreeOf?: string;
  expectedWorkspace?: string;
  taskPersonaBody?: string;
  /** Commit owner state before the engine can discover tools or run a turn. */
  beforeLaunch?: (agentId: string) => Promise<void>;
};

type WorkspacePreparation = Omit<Req<"workspace.prepare">, "session">;
type RecordedPreparation = WorkspacePreparation & { pending?: true };

type StopAgentInput = {
  force?: boolean;
};

type PreparedCreateInputs = {
  id: string;
  type: AgentType;
  role: AgentRole;
  name: string;
  originalCwd: string;
  filesDir: string;
  agentArgs: string[];
  model: string | undefined;
  effort: Effort | null;
  speed: Exclude<AgentSpeed, "standard"> | null;
  fullAccess: boolean;
  normalizedBaseBranch: string | undefined;
  checkout: ResolvedCheckout | null;
  cliSessionId: string | null;
  initialSetupPhase: SetupPhase;
};

/**
 * Subset of `DiffStatsRefresher` the manager calls into. Defined as a
 * narrow interface so the manager doesn't import the refresher class
 * directly — keeps the refresher's wiring at the server-composition level.
 */
export type DiffStatsRefresherHandle = {
  signal: (agentId: string, options?: { trailing?: boolean }) => Promise<void>;
  clear: (agentId: string) => void;
};

/**
 * Records what an agent was launched with as the first post of its Chat
 * feed. Implemented by `ChatService.prepareLaunchContext`; narrowed so the
 * manager never imports the chat module. `prepare` resolves the post (its
 * attachments and their envelope lines) without writing it, so the CLI's
 * first turn can be built from the same id and lines; `record` then writes
 * it. Null means the launch carries no context and nothing is recorded.
 */
export type LaunchContextInput = {
  agentId: string;
  text?: string;
  files?: Array<{ fileId: number }>;
  links?: string[];
  launchedByAgentId?: string | null;
};

export type LaunchContextRecorder = {
  resolvePromptSource?: (
    agentId: string,
    source: PromptSource
  ) => Promise<PromptSource>;
  prepareLaunchContext: (input: LaunchContextInput) => Promise<{
    /** The launch card the briefing is written onto; the first turn names it. */
    id: string;
    /**
     * Every startup file and link, described the way the pane lists
     * them. Not capped: the post may show fewer, but the CLI's first turn
     * has to name all of the context the agent was launched with.
     */
    attachmentLines: string[];
    images?: PromptImage[];
    /** Rejects when the post was not written, including an id collision. */
    record: () => Promise<unknown>;
  } | null>;
  /** The system prompt as the first block of the agent's stream. */
  recordSystemPrompt?: (input: {
    agentId: string;
    prompt: string;
  }) => Promise<unknown>;
  /** One phase of the workspace coming up, drawn in the stream as it runs. */
  recordStartupStep?: (input: {
    agentId: string;
    phase: string;
    label: string;
    cwd?: string;
    status?: "done" | "failed";
    detail?: string;
  }) => Promise<unknown>;
  /** The workspace finished coming up, or failed to. */
  recordStartupDone?: (input: {
    agentId: string;
    error?: string;
    failure?: BlockLaunchFailure;
    cwd?: string;
  }) => Promise<unknown>;
};

/**
 * Where the runners' last reports live. A launch trusts them without asking
 * the runner; a start that proves one stale corrects it here.
 */
export type RunnerReports = {
  /** The runner's and engine's display names, for a failure message. */
  names(
    runnerId: string,
    engine: string
  ): Promise<{ runnerName: string; engineName: string }>;
  stale(failure: BlockLaunchFailure & { detail: string }): void;
};

/** Upper bound on how long a launch waits for its Chat launch post. */
export const LAUNCH_CONTEXT_WRITE_TIMEOUT_MS = 5_000;

/**
 * Upper bound on resolving the launch post before the CLI command is built.
 * Unlike the write, this one is on the launch's critical path — the first
 * turn's envelope needs the post's id and attachment lines — so a slow or
 * hung Chat read gives up and the agent launches with the plain startup
 * prompt and no post, rather than the two disagreeing.
 */
export const LAUNCH_CONTEXT_RESOLVE_TIMEOUT_MS = 5_000;

/** Sentinel for a promise that outlived its bound. */
const TIMED_OUT = Symbol("timed-out");

class RecycleSuperseded extends Error {}
type RecycleRestart = {
  mayStart(): boolean;
  drain?: true;
  requireResume?: true;
};

/** Resolve with the promise's value, or `TIMED_OUT` after `ms`. */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Status note on idle agents an update stopped, until they are resumed. */
export const UPDATE_RESUME_MESSAGE =
  "Dispatch stopped this idle agent for an update. Start it to continue if automatic resume did not finish.";

const RUNNER_RESUME_FAILED =
  "Dispatch couldn't resume this agent after the runner update. Start it to continue.";

type AgentRow = Omit<AgentRecord, "placement"> & {
  runner_id: string;
  updateStamp?: string;
};

/** A refusal the local runner answered with main's worktree status, as main's error. */
function asWorktreeError(error: unknown): never {
  const refusal = worktreeRefusal(error);
  throw refusal ? new GitWorktreeError(refusal.message, refusal.status) : error;
}

type PendingAgentStop = {
  agent_id: string;
  runner_id: string;
  launch_id: string | null;
  force: boolean;
};

function occupiedBranch(branch: string, holder: { id: string; name: string }) {
  return new AgentError(
    `Branch "${branch}" is held by agent "${holder.name}" (${holder.id}). Set createNewBranch: true for a separate checkout, or archive that agent first.`,
    409
  );
}

export class AgentManager {
  private readonly existingCheckoutClaims = new Map<
    string,
    { id: string; name: string; admission: Promise<void> }
  >();
  /** A forced runner update's steps on this manager's sessions. */
  readonly runnerForce: RunnerForceSessions;
  private readonly runnerDrainReceipts = new Map<string, Set<string>>();
  private readonly drainedHostHolds = new Map<string, RunnerHostRecycleHold>();
  private readonly hostRecycler: RunnerHostRecycler;
  private readonly recycleDeferrals = new Map<string, string>();
  private readonly recyclingHosts = new Set<string>();
  private readonly preparingRepositories = new Set<string>();
  private readonly stoppingOrArchiving = new Map<string, number>();
  private endRunnerResume?: (id: string) => Promise<void>;

  private async terminateLifecycle<T>(
    id: string,
    action: () => Promise<T>,
    serialize = true
  ): Promise<T> {
    this.activeCreateLaunches.delete(id);
    this.ownerReviewAttempts.delete(id);
    // A launch still waiting for a start slot never starts its host.
    this.launchGate.cancel(
      id,
      () => new LifecycleSuperseded("Agent startup was cancelled.")
    );
    this.stoppingOrArchiving.set(
      id,
      (this.stoppingOrArchiving.get(id) ?? 0) + 1
    );
    const terminate = async () => {
      // Recorded now: once it is started again, the row looks like the receipt.
      if (this.hasRunnerDrainReceipt(id)) await this.endRunnerResume?.(id);
      return action();
    };
    try {
      return await (serialize || this.preparingRepositories.has(id)
        ? this.serializeLifecycle(id, terminate)
        : terminate());
    } finally {
      const remaining = this.stoppingOrArchiving.get(id)! - 1;
      if (remaining) this.stoppingOrArchiving.set(id, remaining);
      else this.stoppingOrArchiving.delete(id);
      this.retryLegacyMcpHost(id);
    }
  }

  private readonly activeCreateLaunches = new Map<string, string>();
  private readonly launchGate: LaunchGate;
  private readonly ownerReviewAttempts = new Map<string, OwnerReviewAttempt>();
  private ownerReviewFailureHandler?: (
    agentId: string,
    error: unknown,
    attempt: OwnerReviewAttempt
  ) => Promise<void>;
  setOwnerReviewFailureHandler(
    handler: NonNullable<AgentManager["ownerReviewFailureHandler"]>
  ): void {
    this.ownerReviewFailureHandler = handler;
  }

  private readonly lifecycleOperations = new Map<string, Promise<void>>();
  private async serializeLifecycle<T>(
    id: string,
    action: () => Promise<T>
  ): Promise<T> {
    const previous = this.lifecycleOperations.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.lifecycleOperations.set(id, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.lifecycleOperations.get(id) === tail)
        this.lifecycleOperations.delete(id);
      this.retryLegacyMcpHost(id);
    }
  }

  /** Apply a probe only while its exact row is still current and unowned. */
  private async withCurrentHostObservation(
    id: string,
    stamp: string,
    action: () => Promise<void>
  ): Promise<void> {
    await this.serializeLifecycle(id, async () => {
      const { rows } = await this.pool.query<{ stamp: string }>(
        `SELECT EXTRACT(EPOCH FROM updated_at)::text AS stamp FROM agents
         WHERE id = $1 AND deleted_at IS NULL`,
        [id]
      );
      if (
        rows[0]?.stamp !== stamp ||
        this.hasUpdateRecoveryClaim(id, stamp) ||
        this.hasRunnerDrainReceipt(id) ||
        this.holds?.hasLaunch(id)
      )
        return;
      await action();
    });
  }

  private readonly pool: Pool;
  private readonly attentionHistory: AttentionHistory;
  // Session observations must never populate the runner's account-bound
  // reset, auto-reset or watch state. Forget them when the host goes away.
  private readonly sessionQuotas = new Map<string, SessionQuota>();
  getSessionQuota(id: string) {
    return this.sessionQuotas.get(id);
  }
  private quotaUpdated?: (runnerId: string, exhausted: boolean) => void;
  onQuotaUpdated(
    listener: (runnerId: string, exhausted: boolean) => void
  ): void {
    this.quotaUpdated = listener;
  }
  private readonly attentionHistoryListeners = new Set<() => void>();
  onAttentionHistoryChanged(listener: () => void): void {
    this.attentionHistoryListeners.add(listener);
  }
  private readonly archiveCleanupListeners = new Set<
    (agentId: string) => void
  >();
  onArchiveCleanupChanged(listener: (agentId: string) => void): void {
    this.archiveCleanupListeners.add(listener);
  }
  private notifyArchiveCleanupChanged(agentId: string): void {
    for (const listener of this.archiveCleanupListeners) {
      try {
        listener(agentId);
      } catch (err) {
        this.logger.warn({ err, agentId }, "archive cleanup listener failed");
      }
    }
  }
  private readonly archiveCleanup: ArchiveCleanupRunner;
  private readonly archiveCleanupClock?: ArchiveCleanupClock;
  private readonly logger: FastifyBaseLogger;
  private readonly config: AppConfig;
  private directory: import("../runners/host.js").CheckoutDirectory;
  private readonly holds?: RunnerUpdateHolds;
  private readonly recoveredLaunchWaitMs: number;
  private readonly recoveredLaunchPollMs: number;
  private readonly diagnostics: DiagnosticsRecorder;
  private readonly eventBus: AgentEventBus;
  private readonly runtime: AgentRuntime;
  private readonly jobActivity = new Map<string, number>();

  /** Last actual engine event, excluding host heartbeats and snapshots. */
  getLastEngineActivity(id: string): number | undefined {
    return this.jobActivity.get(id);
  }
  private readonly reconciler: Reconciler;
  private readonly streamStore: StreamStore;
  private readonly streamRecorder: StreamRecorder;
  /** Listeners told after the stream changed for an agent (coalesced). */
  private readonly streamWriteListeners: Array<(agentId: string) => void> = [];
  private readonly streamWrites = new StreamWriteThrottle((agentId) => {
    for (const listener of this.streamWriteListeners) {
      try {
        listener(agentId);
      } catch (err) {
        this.logger.warn({ err, agentId }, "stream write listener failed");
      }
    }
  });
  private readonly reconnectProgress = new Map<
    string,
    NonNullable<AgentRecord["reconnect"]>
  >();
  /** Durable controller-update claims; never a replacement for row CAS guards. */
  private readonly updateRecoveryClaims = new Map<string, string>();
  private nextReconcileAt: string | null = null;
  private diffStatsRefresher: DiffStatsRefresherHandle | null = null;
  private launchContextRecorder: LaunchContextRecorder | null = null;
  private readonly agentCreatedListeners: Array<(agent: AgentRecord) => void> =
    [];
  private readonly attentionListeners: Array<
    (event: {
      agent: AgentRecord;
      type: "waiting_user" | "blocked";
      message: string;
      target?: AttentionTarget;
    }) => void | Promise<void>
  > = [];
  private readonly pendingPermissionIds = new Map<string, Set<string>>();
  private readonly modelsLearnedListeners: Array<
    (agentType: AgentType) => void
  > = [];

  constructor(
    pool: Pool,
    logger: FastifyBaseLogger,
    config: AppConfig,
    /** Tests inject a fake runtime; the server takes the configured one. */
    options: {
      runtime?: AgentRuntime;
      runners?: import("../runners/host.js").CheckoutDirectory;
      /** Runner update holds; absent, nothing is ever held. */
      holds?: RunnerUpdateHolds;
      /** How long a launch recovered at startup waits for its runner. */
      recoveredLaunchWaitMs?: number;
      recoveredLaunchPollMs?: number;
      classifySteering?: import("./steering.js").ClassifySteering;
      archiveCleanupClock?: ArchiveCleanupClock;
      /** How many engine startups run at once per runner and engine. */
      launchGate?: LaunchGate;
    } = {}
  ) {
    this.pool = pool;
    this.launchGate = options.launchGate ?? new LaunchGate();
    this.archiveCleanupClock = options.archiveCleanupClock;
    this.attentionHistory = new AttentionHistory(pool, logger, () => {
      for (const listener of this.attentionHistoryListeners) listener();
    });
    this.logger = logger;
    this.config = config;
    this.directory = options.runners ?? runnerDirectory({});
    this.holds = options.holds;
    this.recoveredLaunchWaitMs = options.recoveredLaunchWaitMs ?? 10 * 60_000;
    this.recoveredLaunchPollMs = options.recoveredLaunchPollMs ?? 1_000;
    this.diagnostics = createDiagnosticsRecorder(logger);
    this.eventBus = createAgentEventBus(logger);
    this.streamStore = new StreamStore(pool);
    this.streamRecorder = new StreamRecorder(this.streamStore, logger);
    this.streamRecorder.onAuthenticationRequired((agentId) =>
      this.turnNeedsSignIn(agentId)
    );
    const remoteInbox = createRemoteEventInbox(pool);
    let owner =
      process.env.DISPATCH_INSTANCE_ID || process.env.DISPATCH_MAC_INSTANCE_ID;
    const sessionOwner = async () => {
      if (owner) return owner;
      // A database-backed identity survives controller restarts and is
      // distinct across databases even if their host state root is shared.
      const { rows } = await pool.query<{ value: string }>(
        `INSERT INTO settings (key, value) VALUES ('runner_session_owner', $1)
         ON CONFLICT (key) DO UPDATE SET value = settings.value RETURNING value`,
        [randomUUID()]
      );
      owner = rows[0]!.value;
      return owner;
    };
    this.runtime =
      options.runtime ??
      createAgentRuntime(config, logger, {
        classifySteering: options.classifySteering,
        sessionOwner,
        // Read when used: the child is attached after construction.
        runners: this.directory,
        holds: this.holds,
        remoteInbox,
        preparePromptFiles: (id, images, text) =>
          this.preparePromptFiles(id, images, text),
        recoverRemoteEvent: (agentId) =>
          remoteInbox.recover(agentId, (event) =>
            this.handleRuntimeEvent(agentId, event, 0, true)
          ),
        placement: async (id) => {
          const row = (
            await pool.query<Pick<AgentRow, "cwd" | "runner_id">>(
              "SELECT cwd, runner_id FROM agents WHERE id = $1",
              [id]
            )
          ).rows[0];
          return row ? runnerIdForPlacement(placementFromRow(row)) : null;
        },
        recordLaunch: async (id, launchId) => {
          await pool.query(
            "UPDATE agents SET host_launch_id = $2 WHERE id = $1",
            [id, launchId]
          );
        },
        hostSeq: async (agentId) => {
          const result = await pool.query<{
            host_seq: number;
            host_journal_id: string | null;
          }>("SELECT host_seq, host_journal_id FROM agents WHERE id = $1", [
            agentId,
          ]);
          return {
            seq: result.rows[0]?.host_seq ?? 0,
            journalId: result.rows[0]?.host_journal_id ?? null,
          };
        },
        syncJournal: async (agentId, journalId, reset) => {
          await pool.query(
            `UPDATE agents SET host_journal_id = $2,
              host_seq = CASE WHEN $3 THEN 0 ELSE host_seq END
             WHERE id = $1`,
            [agentId, journalId, reset]
          );
        },
      });
    this.hostRecycler = createRunnerHostRecycler({
      hosts: (runnerId) => this.runtime.runnerHosts?.(runnerId) ?? [],
      recycle: (update, host, active) =>
        this.recycleRunnerHost(update, host, active),
      logger,
    });
    this.runnerForce = createRunnerForceSessions({
      runtime: this.runtime,
      recorder: this.streamRecorder,
      turns: this.streamStore,
      getAgent: async (id) => {
        const agent = await this.getAgent(id);
        return (
          agent && {
            id: agent.id,
            placement: agent.placement,
            status: agent.status,
            cliSessionId: agent.cliSessionId,
          }
        );
      },
      leaving: (id) => this.stoppingOrArchiving.has(id),
      rowClaims: (ids) => this.updateResumeSnapshot(ids),
      resolveSource: async (id, source) =>
        (await this.launchContextRecorder?.resolvePromptSource?.(id, source)) ??
        source,
      streamChanged: (id) => this.notifyStreamWrite(id, true),
      logger,
    });
    this.runtime.onLegacyMcpIdle?.((id) => this.recycleLegacyMcpHost(id));
    this.runtime.onEvent((agentId, event, seq, receivedRemotely) =>
      this.handleRuntimeEvent(agentId, event, seq, receivedRemotely)
    );
    this.reconciler = createReconciler({
      pool,
      logger,
      runtime: this.runtime,
      diagnostics: this.diagnostics,
      getAgent: (id) => this.getAgent(id),
      setAgentStatus: async (id, status, lastError) => {
        await this.setAgentStatus(id, status, lastError);
      },
      notifyBlocked: (id, message) =>
        this.emitAttention(id, "blocked", message),
      setReconnectProgress: (id, phase) => this.setReconnectProgress(id, phase),
      settleStream: async (id, reason) =>
        (await this.streamStore.settleInterrupted(id, reason)).length,
      recoverReplacedHost: (id, updateStamp) =>
        this.recoverReplacedHost(id, updateStamp),
      withCurrentHostObservation: (id, stamp, action) =>
        this.withCurrentHostObservation(id, stamp, action),
      updateResumePending: (id: string, updateStamp: string) =>
        this.hasUpdateRecoveryClaim(id, updateStamp) ||
        this.hasRunnerDrainReceipt(id),
      ...(this.holds && {
        launchHeld: (id: string) => this.holds!.hasLaunch(id),
      }),
    });
    this.archiveCleanup = new ArchiveCleanupRunner({
      pool,
      logger,
      runners: () => this.directory,
      getArchivedAgent: (id) => this.getArchivedAgent(id),
      finishArchivedCheckout: (id) => this.finishArchivedCheckout(id),
      isRunnerRevoked: async (runnerId) =>
        (await this.directory.managementList(true)).some(
          (row) => row.id === runnerId && row.status === "revoked"
        ),
      onChanged: (agentId) => this.notifyArchiveCleanupChanged(agentId),
      onCleared: () => {
        void this.retryRunnerCleanup().catch((err) =>
          this.logger.warn({ err }, "Could not retry runner cleanup")
        );
      },
      clock: options.archiveCleanupClock,
    });
    this.holds?.onRelease((release) => {
      this.retryStopsOnReconnect();
      this.retryArchiveCleanupsOnReconnect();
      return this.resumeHeldLaunches(release.launches);
    });
    // Released before a restart but never settled: drive the same attempt.
    this.holds?.onResume((launches) =>
      this.resumeHeldLaunches(launches, { recovered: true })
    );
  }

  /**
   * A held runner opened: run its launches in the order they were held.
   * Each re-reads its agent first; a stopped, archived or moved agent wins
   * over the launch. A launch onto a runner held again is held again there.
   * Each keeps its launch ID, so a runner that already saw it reconciles it.
   * A recovered launch waits (bounded) for its runner to reconnect first.
   */
  private async resumeHeldLaunches(
    launches: HeldLaunch[],
    { recovered = false }: { recovered?: boolean } = {}
  ): Promise<void> {
    for (const launch of launches) {
      const { agentId, launchId } = launch;
      const resume = async () => {
        if (recovered) await this.waitForRunner(agentId);
        const agent = await this.getAgent(agentId);
        if (agent?.status !== "creating") {
          this.logger.info(
            { agentId, status: agent?.status ?? null },
            "held launch no longer wanted"
          );
          return;
        }
        if (launch.kind === "start" || !launch.create)
          return void (await this.startAgentClaimed(agentId, launchId));
        const create = launch.create;
        // A recovered create has no reliable in-memory retry count.
        if (recovered) this.ownerReviewAttempts.delete(agentId);
        await this.continueLaunch(agentId, {
          workspace: null,
          originalCwd: agent.cwd,
          initialPrompt: create.initialPrompt,
          initialFiles: create.initialFiles,
          startupReferences: create.startupReferences,
          chatLaunchPost: create.chatLaunchPost,
          jobRunId: create.jobRunId,
          launchId,
        });
      };
      // A start ran under the lifecycle lock when it was held, and does so
      // again, so a stop queued meanwhile is seen. A create never was.
      void (
        launch.kind === "start"
          ? this.serializeLifecycle(agentId, resume)
          : resume()
      )
        .catch((error: unknown) =>
          this.logger.warn({ err: error, agentId }, "Held agent launch failed")
        )
        // Reached an outcome, or was held again under a new record.
        .finally(() => this.holds?.settleLaunch(launch.id))
        .catch((error: unknown) =>
          this.logger.warn(
            { err: error, agentId },
            "could not record a resumed launch as settled"
          )
        );
    }
  }

  /** Bounded wait for a recovered launch's runner to reconnect. */
  private async waitForRunner(agentId: string): Promise<void> {
    const agent = await this.getAgent(agentId);
    const placement = agent ? runnerIdForPlacement(agent.placement) : null;
    if (!agent) return;
    const runner = this.directory.for(agent.placement);
    const deadline = Date.now() + this.recoveredLaunchWaitMs;
    while (runner.connection.state !== "ready" && Date.now() < deadline)
      await new Promise((resolve) =>
        setTimeout(resolve, this.recoveredLaunchPollMs)
      );
  }

  /** The runner this agent is placed on is held for an update. */
  async isUpdateHeld(id: string): Promise<boolean> {
    if (!this.holds) return false;
    const agent = await this.getAgent(id);
    return this.holds.isHeld(agent && runnerIdForPlacement(agent.placement));
  }

  /** Register a callback told, coalesced, whenever an agent's stream changed. */
  onStreamWrite(listener: (agentId: string) => void): void {
    this.streamWriteListeners.push(listener);
  }

  private notifyStreamWrite(agentId: string, immediate: boolean): void {
    this.streamWrites.write(agentId, immediate);
  }

  /**
   * One event from an agent's host, in seq order. Folded into the stream
   * rows, then the replay watermark moves; seq 0 is an event the runtime
   * made up for a host that vanished and never moves the watermark.
   */
  private async handleRuntimeEvent(
    agentId: string,
    event: DriverEvent,
    seq: number,
    receivedRemotely = false
  ): Promise<void> {
    if (event.type === "exit") this.sessionQuotas.delete(agentId);
    if (
      (event.type === "session_info" ||
        (event.type === "turn" && event.state === "settled")) &&
      event.quota
    ) {
      if (event.quota.windows.length)
        this.sessionQuotas.set(agentId, event.quota);
      else this.sessionQuotas.delete(agentId);
    }
    if (event.type === "exit" && event.stderrTail === "host_replaced") {
      await this.recoverReplacedHost(agentId, undefined, undefined, true);
      return;
    }
    if (event.type !== "permissions") {
      this.jobActivity.set(agentId, Date.now());
    }
    if (event.type === "permissions") {
      this.attentionHistory.permissions(agentId, event.requests);
      const previous = this.pendingPermissionIds.get(agentId);
      const added = event.requests.filter(
        (request) => !previous?.has(request.id)
      );
      // Update before awaiting: overlapping snapshots must not notify twice.
      if (event.requests.length) {
        this.pendingPermissionIds.set(
          agentId,
          new Set(event.requests.map((request) => request.id))
        );
      } else {
        this.pendingPermissionIds.delete(agentId);
      }
      for (const request of added) {
        await this.emitAttention(
          agentId,
          "waiting_user",
          "Approval needed: " + attentionPreview(request.title)
        );
      }
      const agent = await this.getAgent(agentId);
      if (agent) this.eventBus.publish(agent);
      return;
    }
    if (event.type === "turn" && event.state !== "settled")
      this.attentionHistory.settleBlocked(agentId);
    await this.streamRecorder.handle(event);
    if (receivedRemotely) await this.streamRecorder.flush(agentId);
    if (event.type === "turn" && event.state === "settled" && event.usage) {
      await this.recordUsage(agentId);
    }
    {
      // Runner activity can change the worktree; the refresher throttles Git
      // reads and follows a burst with one last read.
      void this.diffStatsRefresher?.signal(agentId, { trailing: true });
    }
    if (event.type === "turn" && event.state === "settled") {
      this.hostRecycler.settled(agentId);
      // The turn may have switched branches; the sidebar reads git_context.
      void this.populateGitContext(agentId, { publishIfChanged: true }).catch(
        (err) =>
          this.logger.warn({ err, agentId }, "Git context refresh failed")
      );
    }
    if (seq > 0 && !receivedRemotely) {
      await this.pool.query(
        "UPDATE agents SET host_seq = GREATEST(host_seq, $2) WHERE id = $1",
        [agentId, seq]
      );
    }
    // A turn a deliberate stop cut is not the agent blocking; the stop
    // path says what the agent is now.
    if (
      event.type === "turn" &&
      !(
        event.state === "settled" &&
        event.error &&
        this.streamRecorder.isStopping(agentId)
      )
    ) {
      await this.publishTurnActivity(agentId, event);
    }
    if (event.type === "settings") {
      await this.applyEngineConfig(
        agentId,
        event.settings,
        event.source === "engine"
      );
    }
    // A host an update takes down still has its session to resume.
    if (
      event.type === "exit" &&
      !event.expected &&
      !this.hasRunnerDrainReceipt(agentId)
    ) {
      const how =
        event.code === null
          ? event.signal
            ? `on signal ${event.signal}`
            : "unexpectedly"
          : `with code ${event.code}`;
      const tail = event.stderrTail ? `: ${event.stderrTail}` : "";
      await this.markHostExited(
        agentId,
        event.stderrTail === RunnerRevoked.reason
          ? RunnerRevoked.reason
          : `The agent exited ${how}${tail}`
      );
    }
    this.notifyStreamWrite(
      agentId,
      event.type === "turn" || event.type === "exit"
    );
  }

  /** Fold the turn the recorder just settled into the token totals; never fails the event. */
  private async recordUsage(agentId: string): Promise<void> {
    try {
      await syncTurnUsage(this.pool, agentId);
    } catch (err) {
      this.logger.warn({ err, agentId }, "could not record turn usage");
    }
  }

  /** The engine told us its options: record the model it really runs. */
  private async applyEngineConfig(
    agentId: string,
    options: SessionSetting[],
    learnCatalog: boolean
  ): Promise<void> {
    const agent = await this.getAgent(agentId);
    if (!agent) return;
    const { modelChanged, modelsChanged } = await recordEngineModels(
      { pool: this.pool, logger: this.logger },
      {
        id: agent.id,
        type: agent.type,
        model: agent.model ?? null,
        requestedModel: agent.requestedModel,
      },
      options,
      learnCatalog,
      {
        runnerId: runnerIdForPlacement(agent.placement),
        settings: runnerDirectory(this.checkoutReadRunners()).for(
          agent.placement
        ).settings,
      }
    );
    const effortChanged = await recordEngineEffort(this.pool, agent, options);
    const speedChanged = await recordEngineSpeed(this.pool, agent, options);
    if (modelChanged || effortChanged || speedChanged)
      this.eventBus.publish(await this.getRequiredAgent(agentId));
    if (modelsChanged) {
      for (const listener of this.modelsLearnedListeners) {
        try {
          listener(agent.type);
        } catch (err) {
          this.logger.warn({ err, agentId }, "models learned listener failed");
        }
      }
    }
  }

  /** A turn change updates live presence; a failed turn also asks for attention. */
  private async publishTurnActivity(
    agentId: string,
    event: Extract<DriverEvent, { type: "turn" }>
  ): Promise<void> {
    const agent = await this.getAgent(agentId);
    if (!agent || agent.status !== "running") return;
    if (event.state === "settled") {
      // A fresh rejection can arrive without a new plan snapshot. Never
      // refresh from a stale journal replay of either observation.
      const exhausted = event.errorKind === "quota_exhausted";
      const at = exhausted
        ? (event.quotaRejectedAt ?? event.quota?.observedAt)
        : event.quota?.observedAt;
      if (at && Math.abs(Date.now() - Date.parse(at)) < 60_000)
        this.quotaUpdated?.(runnerIdForPlacement(agent.placement), exhausted);
    }
    if (event.state === "settled" && (event.error || agent.usageLimit)) {
      await this.emitAttention(
        agentId,
        "blocked",
        attentionPreview(
          agent.usageLimit
            ? usageLimitLabel(agent.usageLimit.resetsAt)
            : event.error!
        )
      );
    }
    this.eventBus.publish(await this.getRequiredAgent(agentId));
  }

  /** The agent asked the user something in Chat: it is waiting on them now. */
  async noteQuestionPosted(
    agentId: string,
    text: string,
    target?: AttentionTarget
  ): Promise<void> {
    const agent = await this.getAgent(agentId);
    if (!agent || agent.status !== "running") return;

    await this.emitAttention(
      agentId,
      "waiting_user",
      attentionPreview(text),
      target
    );
    this.eventBus.publish(await this.getRequiredAgent(agentId));
  }

  /** The engine or its host died on its own: the agent cannot stay running. */
  private async markHostExited(
    agentId: string,
    message: string
  ): Promise<void> {
    const agent = await this.getAgent(agentId);
    if (!agent || agent.status !== "running") return;
    await this.setAgentStatus(agentId, "error", message.slice(0, 1000));

    await this.emitAttention(agentId, "blocked", message.slice(0, 200));
    this.eventBus.publish(await this.getRequiredAgent(agentId));
  }

  /**
   * Where a prompt for this agent goes. `live` when its host is up; `inert`
   * when the runtime has no processes at all (e2e), which callers treat as
   * "record it, nothing to deliver to".
   */
  async getTerminalAccess(id: string): Promise<AgentTerminalAccess> {
    // Recycling keeps the existing Dispatch queue open while its lifecycle
    // lock owns the replacement. A positive probe is read-only and may admit
    // chat to that queue; missing-host decisions still take the lock below.
    if (this.recyclingHosts.has(id) && !this.stoppingOrArchiving.has(id)) {
      const agent = await this.getRequiredAgent(id);
      if (
        agent.status === "running" &&
        (await this.runtime.isAlive(id)) &&
        this.recyclingHosts.has(id) &&
        !this.stoppingOrArchiving.has(id)
      )
        return { mode: "live" };
    }
    return this.serializeLifecycle(id, async () => {
      const agent = await this.getRequiredAgent(id);
      if (agent.status !== "running" && agent.status !== "creating") {
        throw new AgentError("Agent is not running.", 409);
      }
      if (!this.runtime.tracksProcesses()) {
        return {
          mode: "inert",
          message:
            "Agent is running in inert mode. No engine process is attached in this environment.",
        };
      }
      const { rows } = await this.pool.query<{ stamp: string }>(
        `SELECT EXTRACT(EPOCH FROM updated_at)::text AS stamp FROM agents
       WHERE id = $1 AND deleted_at IS NULL`,
        [id]
      );
      if (
        (rows[0] && this.hasUpdateRecoveryClaim(id, rows[0].stamp)) ||
        this.hasRunnerDrainReceipt(id) ||
        this.holds?.hasLaunch(id)
      )
        throw new AgentError("Agent is still starting.", 409);
      if (!(await this.runtime.isAlive(id))) {
        // The host is spawned at the end of `creating`; a prompt that arrives
        // during workspace setup has nowhere to go yet, but the agent is not
        // dead either.
        if (agent.status === "creating") {
          throw new AgentError("Agent is still starting.", 409);
        }
        await this.setAgentStatus(
          id,
          "stopped",
          "The agent host is no longer running."
        );
        throw new AgentError(
          "Agent session is not available. Start the agent again.",
          409
        );
      }
      return { mode: "live" };
    });
  }

  private cancelSchedules?: (id: string) => Promise<void>;
  attachScheduleCancellation(cancel: (id: string) => Promise<void>): void {
    this.cancelSchedules = cancel;
  }

  /** `files.get`: a file in the agent's session, read through its runner. */
  async collectSessionFile(
    agent: AgentRecord,
    filePath: string
  ): Promise<Buffer> {
    return getSessionFile(
      this.sessionRunner(agent),
      sessionFromWire(agent.id),
      filePath
    );
  }

  /**
   * `files.put`: hand one file to the agent through its runner and return
   * the path it opens. A local runner hands it over where it is.
   */
  async deliverSessionFile(
    agent: AgentRecord,
    source: string,
    name: string,
    purpose: "prompt" | "reference" = "prompt"
  ) {
    return putSessionFile(
      this.sessionRunner(agent),
      sessionFromWire(agent.id),
      source,
      name,
      purpose
    );
  }

  /** The runner an agent's session is on, bound to that session. */
  private sessionRunner(agent: AgentRecord) {
    const { directory, placement } = checkoutRunners(
      this.checkoutReadRunners(),
      agent
    );
    return directory.for(placement);
  }

  /**
   * Put a prompt's files and point its text at where the agent opens them.
   * A file that cannot be handed over is left out with a warning, and the
   * text keeps its reference, as main does for a missing image.
   */
  private async preparePromptFiles(
    id: string,
    images: PromptImage[],
    text: string
  ): Promise<{ images: PromptImage[]; text: string }> {
    if (!images.some((image) => image.runnerName !== undefined))
      return { images, text };
    const agent = await this.getRequiredAgent(id);
    const prepared: PromptImage[] = [];
    const delivered = new Map<string, string | null>();
    for (const { path: source, mimeType, runnerName } of images) {
      if (runnerName === undefined) {
        prepared.push({ path: source, mimeType });
        continue;
      }
      let destination = delivered.get(source);
      if (destination === undefined) {
        try {
          destination = await this.deliverSessionFile(
            agent,
            source,
            runnerName
          );
        } catch (error) {
          if (isUpdateFenced(error)) throw error;
          this.logger.warn(
            { err: error, agentId: id },
            "Native prompt file is unavailable"
          );
          destination = null;
        }
        delivered.set(source, destination);
      }
      if (destination !== null && isPromptImageMimeType(mimeType))
        prepared.push({ path: destination, mimeType });
    }
    for (const [source, destination] of delivered)
      if (destination !== null && destination !== source)
        text = text.split(source).join(destination);
    return { images: prepared, text };
  }

  /** Secrets the user handed an agent go when it stops or is archived. */
  private deleteSecrets?: (id: string) => Promise<void>;
  attachSecretCleanup(cleanup: (id: string) => Promise<void>): void {
    this.deleteSecrets = cleanup;
  }

  private async releaseSecrets(id: string): Promise<void> {
    await this.deleteSecrets?.(id).catch((err) =>
      this.logger.warn({ err, agentId: id }, "could not delete agent secrets")
    );
  }

  /** Queue one turn; see AgentRuntime.prompt. */
  promptAgent(
    id: string,
    text: string,
    source?: PromptSource,
    opts?: PromptOptions
  ): { accepted: Promise<void>; settled: Promise<void> } {
    return this.runtime.prompt(id, text, source, opts);
  }

  /** A turn is running or prompts are waiting behind one. */
  isPromptHeld(id: string): boolean {
    return this.runtime.isBusy(id);
  }

  hasOpenTurn(id: string): boolean {
    return this.runtime.hasOpenTurn(id);
  }

  /** Read structured inventory from the existing agent session. */
  getMcpInventory(id: string) {
    return this.runtime.getMcpInventory(id);
  }

  getBackgroundWork(id: string) {
    return (
      this.runtime.getBackgroundWork?.(id) ??
      Promise.resolve({ status: "unsupported" as const, items: [] })
    );
  }

  /** The live session's ACP slash commands, including advertised skills. */
  getCommands(id: string): SessionCommand[] | null {
    return this.runtime.getCommands(id);
  }

  /** The live session's config options (model, effort, mode); null without one. */
  getConfigOptions(id: string): SessionSetting[] | null {
    return this.runtime.getConfigOptions(id);
  }

  /**
   * Change one of the live session's config options. The engine's `config`
   * event that follows moves `agents.model`, so a restart resumes on the
   * model chosen here.
   */
  async setConfigOption(
    id: string,
    configId: string,
    value: string
  ): Promise<SessionSetting[]> {
    const access = await this.getTerminalAccess(id);
    if (access.mode !== "live") {
      throw new AgentError(access.message, 409);
    }
    const option = this.runtime
      .getConfigOptions(id)
      ?.find((o) => o.id === configId);
    if (!option) {
      throw new AgentError("The engine does not offer that setting.", 400);
    }
    if (option.role === "mode") {
      throw new AgentError(
        "Choose the access mode when creating the agent.",
        400
      );
    }
    try {
      const result = await this.runtime.setConfigOption(id, configId, value);
      if (result.find((item) => item.id === configId)?.current === value) {
        if (option.role === "model") {
          await this.pool.query(
            "UPDATE agents SET requested_model = $2 WHERE id = $1 AND type = 'antigravity'",
            [id, value]
          );
        } else if (option.role === "effort") {
          await this.pool.query(
            "UPDATE agents SET requested_effort = NULLIF($2, 'default') WHERE id = $1 AND type = 'antigravity'",
            [id, value]
          );
        }
      }
      return result;
    } catch (err) {
      throw new AgentError(
        err instanceof Error ? err.message : String(err),
        409
      );
    }
  }

  getPermissions(id: string) {
    return this.runtime.getPermissions(id);
  }

  async answerPermission(
    id: string,
    requestId: string,
    optionId: string | null
  ): Promise<void> {
    if (!(await this.getAgent(id)))
      throw new AgentError("Agent not found.", 404);
    try {
      await this.runtime.answerPermission(id, requestId, optionId);
    } catch (err) {
      throw new AgentError(
        err instanceof Error ? err.message : String(err),
        409
      );
    }
  }

  /** Sample the hosts of agents counted as running in Service Resources. */
  async sampleAgentSessions(): Promise<{
    runningAgentCount: number;
    samples: Res<"session.sample">["samples"];
    samplingFailed?: boolean;
  }> {
    const groups = new Map<
      string,
      { placement: ReturnType<typeof runnerIdForPlacement>; ids: string[] }
    >();
    let runningAgentCount = 0;
    for (const agent of await this.listAgents()) {
      if (!["creating", "running", "stopping"].includes(agent.status)) continue;
      runningAgentCount++;
      const placement = runnerIdForPlacement(agent.placement);
      const key = JSON.stringify(placement);
      let group = groups.get(key);
      if (!group) {
        group = { placement, ids: [] };
        groups.set(key, group);
      }
      group.ids.push(agent.id);
    }
    const results = await Promise.allSettled(
      [...groups.values()].map(
        async ({ placement, ids }) =>
          (await this.runtime.sampleSessions?.(placement, ids)) ?? []
      )
    );
    return {
      runningAgentCount,
      samples: results.flatMap((result) =>
        result.status === "fulfilled" ? result.value : []
      ),
      samplingFailed: results.some((result) => result.status === "rejected"),
    };
  }

  /**
   * Update recovery receipt: the exact `updated_at` of each agent row that
   * still says `running`, read after its host was stopped.
   */
  async updateResumeSnapshot(
    ids: string[]
  ): Promise<{ id: string; updatedAt: string }[]> {
    if (ids.length === 0) return [];
    const result = await this.pool.query<{ id: string; updated_at: string }>(
      `SELECT id, updated_at::text AS updated_at FROM agents
        WHERE id = ANY($1) AND status = 'running' AND deleted_at IS NULL
        ORDER BY id`,
      [ids]
    );
    return result.rows.map((row) => ({
      id: row.id,
      updatedAt: row.updated_at,
    }));
  }

  /**
   * Receipt entries whose row is exactly as the fence left it: still
   * `running`, not deleted, `updated_at` unchanged. Anything else (a stop,
   * archive or edit since, or a migration touching the row) is not resumed.
   */
  async eligibleUpdateResumes(
    entries: { id: string; updatedAt: string }[]
  ): Promise<Set<string>> {
    const eligible = new Set<string>();
    for (const entry of entries) {
      try {
        const result = await this.pool.query(
          `SELECT 1 FROM agents
            WHERE id = $1 AND status = 'running' AND deleted_at IS NULL
              AND updated_at = $2::timestamptz`,
          [entry.id, entry.updatedAt]
        );
        if (result.rows.length === 1) eligible.add(entry.id);
      } catch (err) {
        // An unparseable timestamp is an uncertain entry: skip it.
        this.logger.warn({ err, agentId: entry.id }, "Ignoring resume entry");
      }
    }
    return eligible;
  }

  /** Register the durable receipt before restoration can classify hosts as lost. */
  async setUpdateRecoveryClaims(
    entries: { id: string; updatedAt: string }[]
  ): Promise<void> {
    const valid = entries.filter((entry) =>
      Number.isFinite(Date.parse(entry.updatedAt))
    );
    const next = new Map<string, string>();
    if (valid.length) {
      // Do not hold new work or an already-claimed start across restoration.
      // A database error propagates; it cannot be mistaken for stale intent.
      const { rows } = await this.pool.query<{ id: string; stamp: string }>(
        `SELECT a.id, EXTRACT(EPOCH FROM a.updated_at)::text AS stamp FROM agents a
         JOIN jsonb_to_recordset($1::jsonb) AS claim(id text, "updatedAt" timestamptz)
           ON a.id = claim.id AND a.updated_at = claim."updatedAt"
         WHERE a.status = 'running' AND a.deleted_at IS NULL`,
        [JSON.stringify(valid)]
      );
      for (const row of rows) next.set(row.id, row.stamp);
    }
    this.updateRecoveryClaims.clear();
    for (const [id, stamp] of next) this.updateRecoveryClaims.set(id, stamp);
  }

  private hasUpdateRecoveryClaim(
    id: string,
    updateStamp: string | undefined
  ): boolean {
    const claimed = this.updateRecoveryClaims.get(id);
    return claimed !== undefined && claimed === updateStamp;
  }

  /** One lifecycle claim for replacement recovery, during boot or later probes. */
  private async recoverReplacedHost(
    id: string,
    updateStamp?: string,
    collect?: (entry: { id: string; updatedAt: string }) => void,
    knownReplacement = false
  ): Promise<boolean> {
    return this.serializeLifecycle(id, async () => {
      if (
        this.stoppingOrArchiving.has(id) ||
        this.hasUpdateRecoveryClaim(id, updateStamp) ||
        // An event has no row stamp. Leave any durable recovery owner in charge.
        (updateStamp === undefined && this.updateRecoveryClaims.has(id)) ||
        this.hasRunnerDrainReceipt(id)
      )
        return true;
      if (updateStamp !== undefined) {
        const { rows } = await this.pool.query<{ stamp: string }>(
          `SELECT EXTRACT(EPOCH FROM updated_at)::text AS stamp FROM agents WHERE id = $1 AND deleted_at IS NULL`,
          [id]
        );
        if (rows[0]?.stamp !== updateStamp) return true;
      }
      const agent = await this.getAgent(id);
      if (!agent || agent.status !== "running") return false;
      if (!knownReplacement && !this.runtime.takeHostReplacement?.(id))
        return false;
      await this.streamRecorder.reconcile(id);
      await this.setAgentStatus(
        id,
        "stopped",
        UPDATE_RESUME_MESSAGE,
        (updatedAt) => {
          const entry = { id, updatedAt };
          if (collect) collect(entry);
          else void this.resumeAgentsAfterUpdate([entry]);
        },
        "running"
      );
      return true;
    });
  }

  /**
   * Start the idle hosts an update stopped, one at a time. Each must still
   * match the saved status and timestamp, so a user who stopped,
   * started or archived it in the meantime wins. No prompt is replayed: the
   * fence only stopped hosts with no turn running and nothing queued.
   */
  async resumeAgentsAfterUpdate(
    entries: { id: string; updatedAt: string }[],
    expectedStatus: "stopped" | "running" = "stopped"
  ): Promise<string[]> {
    const resumed: string[] = [];
    for (const { id, updatedAt } of entries) {
      if (!Number.isFinite(Date.parse(updatedAt))) {
        this.logger.warn(
          { agentId: id },
          "Ignoring an invalid update resume timestamp"
        );
        continue;
      }
      const started = await this.serializeLifecycle(id, async () => {
        if (this.stoppingOrArchiving.has(id)) return false;
        const current = await this.pool.query(
          `UPDATE agents SET status = 'creating', last_error = NULL, updated_at = NOW()
          WHERE id = $1 AND status = $3 AND deleted_at IS NULL
            AND updated_at = $2::timestamptz RETURNING id`,
          [id, updatedAt, expectedStatus]
        );
        if (this.stoppingOrArchiving.has(id)) return false;
        if (current.rows.length !== 1) {
          const { rows } = await this.pool.query<{ unchanged: boolean }>(
            `SELECT updated_at = $2::timestamptz AS unchanged FROM agents
             WHERE id = $1 AND deleted_at IS NULL`,
            [id, updatedAt]
          );
          // Deleted or changed rows are superseding user intent/new work. An
          // unchanged row is not a proven outcome: retain the receipt and retry.
          if (rows[0]?.unchanged)
            throw new Error(`Update resume claim was not acquired for ${id}`);
          return false;
        }
        try {
          await this.startAgentClaimed(id);
          return true;
        } catch (err) {
          // startAgent already recorded the error and raised attention.
          this.logger.warn({ err, agentId: id }, "Resume after update failed");
          return false;
        }
      });
      if (started) resumed.push(id);
    }
    return resumed;
  }

  /** Agents whose host process is alive, attached or not. */
  listHostedAgentIds(): Promise<string[]> {
    return this.runtime.listHosted();
  }

  /**
   * Update recovery: live hosts whose activity the server cannot vouch for.
   * A host it is not attached to (or whose engine is down) could be mid-turn.
   */
  async recoveryHostActivity(): Promise<{
    busy: string[];
    unattached: string[];
  }> {
    const busy: string[] = [];
    const unattached: string[] = [];
    for (const id of await this.runtime.listHosted()) {
      if (this.runtime.getCommands(id) === null) unattached.push(id);
      else if (this.runtime.isBusy(id)) busy.push(id);
    }
    return { busy, unattached };
  }

  /**
   * Update recovery: hosts outlive a service stop and would keep writing
   * their journals during the backup. Stop idle ones through the runtime
   * only (which removes just their socket and pid files), so agent rows keep
   * their running intent. Reports which it stopped and which still run.
   */
  async stopIdleHostsForRecovery(
    timeoutMs: number
  ): Promise<{ stopped: string[]; remaining: string[] }> {
    const idle = (await this.runtime.listHosted()).filter(
      (id) => !this.runtime.isBusy(id)
    );
    await Promise.race([
      Promise.allSettled(
        idle.map((id) =>
          this.runtime.stopIdleHostForRecovery
            ? this.runtime.stopIdleHostForRecovery(id)
            : this.runtime.stop(id, false)
        )
      ),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
    const remaining = await this.runtime.listHosted();
    return {
      stopped: idle.filter((id) => !remaining.includes(id)),
      remaining,
    };
  }

  controlQueuedPrompt(
    agentIds: string[],
    blockId: string,
    action: QueuedPromptAction
  ): QueuedPromptControl {
    return this.runtime.controlQueuedPrompt(agentIds, blockId, action);
  }

  interruptDelivery(agentIds: string[], blockId: string): Promise<boolean> {
    return (
      this.runtime.interruptDelivery?.(agentIds, blockId) ??
      Promise.resolve(false)
    );
  }

  /** Cancel the running turn (Stop). */
  async cancelTurn(id: string): Promise<void> {
    await this.cancelSchedules?.(id).catch((err) =>
      this.logger.warn(
        { err, agentId: id },
        "could not cancel scheduled messages"
      )
    );
    await this.runtime.cancel(id);
  }

  private async sendPromptDetached(
    id: string,
    text: string,
    what: string,
    opts?: PromptOptions,
    source?: PromptSource
  ): Promise<void> {
    const resolved = await this.launchContextRecorder?.resolvePromptSource?.(
      id,
      source ?? { source: "system", text: what }
    );
    const { accepted, settled } = this.runtime.prompt(
      id,
      text,
      resolved ?? source,
      opts
    );
    accepted.catch((err: unknown) =>
      this.logger.warn({ err, agentId: id }, `${what} was not accepted`)
    );
    settled.catch((err: unknown) =>
      this.logger.warn({ err, agentId: id }, `${what} failed`)
    );
  }

  /**
   * At boot: reconnect to every host that outlived the last server process.
   * An agent whose host is gone is marked stopped rather than left "running"
   * with nothing behind it. A host that is alive but didn't answer this
   * one attach attempt (busy journal replay, boot contention) is left
   * "running" rather than declared lost: `reconcileAgents()` runs right
   * after this and would otherwise hand a still-live, possibly mid-turn
   * host to `cleanupOrphanedHosts` for force-stopping. The periodic
   * reconciler keeps retrying the reconnect for it.
   */
  async restoreRunningAgents(options?: {
    /** Idle agents an update fenced; marked for `resumeAgentsAfterUpdate`. */
    resumeAfterUpdate?: ReadonlySet<string>;
  }): Promise<{
    attached: string[];
    lost: string[];
    resumes: { id: string; updatedAt: string }[];
  }> {
    const resumes: { id: string; updatedAt: string }[] = [];
    const attached: string[] = [];
    const lost: string[] = [];
    const pending: string[] = [];
    const isAlive =
      this.runtime.inventoryLiveness?.() ??
      this.runtime.isAlive.bind(this.runtime);
    const result = await this.pool.query<{
      id: string;
      cwd: string;
      workspacePath: string | null;
      worktreePath: string | null;
      gitContext: AgentRecord["gitContext"];
      preparationPending: boolean | null;
      updateStamp: string;
      runner_id: string;
    }>(
      `SELECT id, cwd, runner_id, EXTRACT(EPOCH FROM updated_at)::text AS "updateStamp", workspace_path AS "workspacePath",
              worktree_path AS "worktreePath", git_context AS "gitContext",
              (status = 'creating' AND runner_preparation->'pending' = 'true'::jsonb) AS "preparationPending" FROM agents
        WHERE status IN ('running', 'creating') AND deleted_at IS NULL
        ORDER BY created_at`
    );
    for (const row of result.rows) {
      // Set for a receipt's agent too: the reconciler attaches it if the
      // update gives up resuming it.
      this.streamRecorder.setCwd(row.id, agentStreamDirectory(row));
      // Its launch is held for a runner update and runs when that opens.
      if (
        this.hasUpdateRecoveryClaim(row.id, row.updateStamp) ||
        this.holds?.hasLaunch(row.id) ||
        this.hasRunnerDrainReceipt(row.id)
      )
        continue;
      // One agent's runner answering with an error must not stop the rest
      // from being restored. Its state is unknown, not exited: the
      // reconciler checks it again, as for an agent still pending.
      let attachedToHost: boolean;
      let alive: boolean | "unknown";
      try {
        attachedToHost =
          !row.preparationPending && (await this.runtime.attach(row.id));
        alive =
          !row.preparationPending &&
          (attachedToHost || (await isAlive(row.id)));
      } catch (err) {
        this.logger.warn(
          { err, agentId: row.id },
          "Could not read the agent host during recovery; checking it again later"
        );
        pending.push(row.id);
        continue;
      }
      if (this.runtime.inspectHost) {
        try {
          const host = await this.runtime.inspectHost(row.id);
          this.logger.info({ host }, "Observed session host during recovery");
        } catch (err) {
          this.logger.warn(
            { err, agentId: row.id },
            "Session host inspection failed"
          );
        }
      }
      if (attachedToHost) {
        attached.push(row.id);
        continue;
      }
      if (alive) {
        pending.push(row.id);
        continue;
      }
      lost.push(row.id);
      if (
        await this.recoverReplacedHost(row.id, row.updateStamp, (entry) =>
          resumes.push(entry)
        )
      )
        continue;
      await this.withCurrentHostObservation(
        row.id,
        row.updateStamp,
        async () => {
          await this.streamStore.settleInterrupted(
            row.id,
            "the agent was not running when Dispatch restarted"
          );
          await this.setAgentStatus(
            row.id,
            "stopped",
            options?.resumeAfterUpdate?.has(row.id)
              ? UPDATE_RESUME_MESSAGE
              : "The agent host was not running when Dispatch restarted.",
            (updatedAt) => {
              if (options?.resumeAfterUpdate?.has(row.id))
                resumes.push({ id: row.id, updatedAt });
            }
          );
        }
      );
    }
    if (attached.length || lost.length || pending.length) {
      this.logger.info({ attached, lost, pending }, "Restored running agents");
    }
    return { attached, lost, resumes };
  }

  /** Register for agent record changes from the runtime and lifecycle. */
  onAgentUpdated(listener: AgentEventListener): void {
    this.eventBus.subscribe(listener);
  }

  onAttention(
    listener: (event: {
      agent: AgentRecord;
      type: "waiting_user" | "blocked";
      message: string;
      target?: AttentionTarget;
    }) => void | Promise<void>
  ): void {
    this.attentionListeners.push(listener);
  }

  /** The lifecycle timer's next probe time, shared with reconnecting cards. */
  async setNextReconcileAt(at: string | null): Promise<void> {
    this.nextReconcileAt = at;
    await Promise.all(
      [...this.reconnectProgress]
        .filter(([, progress]) => progress.phase === "waiting")
        .map(([id]) => this.setReconnectProgress(id, "waiting"))
    );
  }

  private async setReconnectProgress(
    id: string,
    phase: "trying" | "waiting" | null
  ): Promise<void> {
    const next = phase
      ? {
          phase,
          nextRetryAt: phase === "waiting" ? this.nextReconcileAt : null,
        }
      : null;
    const current = this.reconnectProgress.get(id);
    if (
      current?.phase === next?.phase &&
      current?.nextRetryAt === next?.nextRetryAt
    ) {
      return;
    }
    if (next) this.reconnectProgress.set(id, next);
    else this.reconnectProgress.delete(id);
    const agent = await this.getAgent(id);
    if (agent) this.eventBus.publish(agent);
  }

  private async emitAttention(
    agentId: string,
    type: "waiting_user" | "blocked",
    message: string,
    target?: AttentionTarget
  ): Promise<void> {
    if (type === "blocked") this.attentionHistory.blocked(agentId, message);
    const agent = await this.getAgent(agentId);
    if (!agent) return;
    for (const listener of this.attentionListeners) {
      try {
        void Promise.resolve(listener({ agent, type, message, target })).catch(
          (err) =>
            this.logger.warn(
              { err, agentId },
              "Agent attention listener failed"
            )
        );
      } catch (err) {
        this.logger.warn({ err, agentId }, "Agent attention listener failed");
      }
    }
  }

  /** Register a callback told when an engine's published model list changed the catalog for its type. */
  onModelsLearned(listener: (agentType: AgentType) => void): void {
    this.modelsLearnedListeners.push(listener);
  }

  /** Register a callback invoked immediately after an agent record is INSERTed. */
  onAgentCreated(listener: (agent: AgentRecord) => void): void {
    this.agentCreatedListeners.push(listener);
  }

  /**
   * Inject the diff-stats refresher singleton. Wired post-construction so
   * the manager and refresher can each take a reference to the other
   * without a circular constructor dance.
   */
  attachDiffStatsRefresher(refresher: DiffStatsRefresherHandle): void {
    this.diffStatsRefresher = refresher;
  }

  /** Bind a directory supplied by the composition; no implementation escapes it. */
  attachRunnerDirectory(
    directory: import("../runners/host.js").CheckoutDirectory
  ): void {
    this.directory = directory;
  }

  checkoutReadRunners(): import("../runners/host.js").CheckoutDirectory {
    return this.directory;
  }

  /**
   * Inject the Chat feed's launch-context recorder. Wired post-construction
   * because the chat service reads agents through this manager.
   */
  attachLaunchContextRecorder(recorder: LaunchContextRecorder): void {
    this.launchContextRecorder = recorder;
  }

  /** Inject the runners' last reports; see `RunnerReports`. */
  attachRunnerReports(reports: RunnerReports): void {
    this.runnerReports = reports;
  }
  private runnerReports: RunnerReports | null = null;

  /**
   * A failure a stale runner report explains: the specific message and what
   * to fix, with the report corrected so the next screen is right.
   */
  private async staleReportFailure(
    id: string,
    error: unknown
  ): Promise<{ message: string; failure: BlockLaunchFailure } | undefined> {
    const classified = launchFailureOf(error);
    if (!classified) return undefined;
    const { kind } = classified;
    const agent = await this.getAgent(id).catch(() => null);
    if (!agent) return undefined;
    const failure: BlockLaunchFailure = {
      kind,
      engine: agent.type,
      runnerId: runnerIdForPlacement(agent.placement),
    };
    this.runnerReports?.stale({ ...failure, detail: classified.detail });
    const names = (await this.runnerReports
      ?.names(failure.runnerId, failure.engine)
      .catch(() => undefined)) ?? {
      runnerName: failure.runnerId,
      engineName: failure.engine,
    };
    return {
      message: launchFailureMessage(kind, names.engineName, names.runnerName),
      failure,
    };
  }

  /** A turn that failed on sign-in proves the engine signed out. */
  private async turnNeedsSignIn(agentId: string): Promise<void> {
    const agent = await this.getAgent(agentId).catch(() => null);
    if (!agent) return;
    this.runnerReports?.stale({
      kind: "signed_out",
      engine: agent.type,
      runnerId: runnerIdForPlacement(agent.placement),
      detail: "authentication_required",
    });
  }

  /** The stream is blocks only: every turn gets a block through these. */
  attachTurnBlocks(turnBlocks: TurnBlocks): void {
    this.streamRecorder.setTurnBlocks({
      ...turnBlocks,
      responseSplit: async (input) => {
        await turnBlocks.responseSplit?.(input);
        // A new response is still the same execution turn, but its deep link
        // changed. Publish that pointer without inventing a new turn event.
        const agent = await this.getAgent(input.agentId);
        if (agent) this.eventBus.publish(agent);
      },
    });
  }

  async listAgents(): Promise<AgentRecord[]> {
    const result = await this.pool.query<AgentRow>(
      `${this.baseAgentSelectSql()} ORDER BY created_at DESC`
    );
    return result.rows.map((row) => this.agentFromRow(row));
  }

  async terminalBackend(id: string): Promise<TerminalBackend | null> {
    const agent = await this.getAgent(id);
    if (!agent) return null;
    return terminalBackendFor(this.checkoutReadRunners(), agent);
  }

  async getAgent(id: string): Promise<AgentRecord | null> {
    const result = await this.pool.query<AgentRow>(
      `${this.baseAgentSelectSql()} AND id = $1`,
      [id]
    );
    const [row] = result.rows;
    return row ? this.agentFromRow(row) : null;
  }

  getSessionIdentity(agentId: string) {
    return this.runtime.sessionIdentity?.(agentId) ?? null;
  }

  private agentFromRow({
    runner_id,
    updateStamp,
    ...agent
  }: AgentRow): AgentRecord {
    return this.withLiveActivity(
      {
        ...agent,
        placement: placementFromRow({ runner_id }),
      },
      updateStamp
    );
  }

  /**
   * The select reads `activity` from the rows; whether a turn is running
   * right now only the runtime knows, and it outranks what the rows say.
   */
  private withLiveActivity(
    agent: AgentRecord,
    updateStamp?: string
  ): AgentRecord {
    const waitingForUpdate =
      agent.status === "running" &&
      this.hasUpdateRecoveryClaim(agent.id, updateStamp);
    const reconnect = waitingForUpdate
      ? {
          phase: "waiting" as const,
          nextRetryAt: null,
          reason: "update" as const,
        }
      : agent.status === "running" && agent.lastError === RECONNECT_WARNING
        ? (this.reconnectProgress.get(agent.id) ?? {
            phase: "waiting" as const,
            nextRetryAt: this.nextReconcileAt,
          })
        : null;
    const live = this.liveActivity({
      ...agent,
      reconnect,
      inputState: this.runtime.inputState?.(agent.id),
    });
    // The open turn comes from the stream; only ACP's live turn state decides
    // whether it is still current. Derived activity is a separate UI summary.
    if (agent.status === "running" && this.runtime.hasOpenTurn(agent.id))
      return live;
    return live.currentTurn === null ? live : { ...live, currentTurn: null };
  }

  private liveActivity(agent: AgentRecord): AgentRecord {
    if (
      agent.status === "running" &&
      this.runtime.getPermissions(agent.id).requests.length
    )
      return { ...agent, activity: "waiting" };
    const resting =
      agent.activity === "idle" ||
      agent.activity === "waiting" ||
      agent.activity === "blocked";
    if (
      agent.status === "running" &&
      resting &&
      this.runtime.hasOpenTurn(agent.id)
    ) {
      return { ...agent, activity: "working" };
    }
    return agent;
  }

  async renameAgent(id: string, name: string): Promise<AgentRecord> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new AgentError("Agent name must not be empty.", 400);
    }

    await this.getRequiredAgent(id);
    await persistSessionName(this.pool, id, trimmed);
    return (await this.getAgent(id)) as AgentRecord;
  }

  /**
   * Populate `git_context` for an agent at lifecycle boundaries (creation,
   * setup-complete, restart). Probe the runner's current checkout. Failures
   * mark the stored context stale so the existing value stays visible.
   *
   * With `publishIfChanged`, an unchanged probe writes nothing, and a
   * changed one is published — for refreshes between lifecycle boundaries,
   * where the agent may have switched branches.
   */
  async populateGitContext(
    id: string,
    opts: { publishIfChanged?: boolean } = {}
  ): Promise<void> {
    const agent = await this.getAgent(id);
    if (!agent) return;

    const { directory, placement } = checkoutRunners(
      this.checkoutReadRunners(),
      agent
    );
    let value: AgentRecord["gitContext"];
    try {
      const context = await directory.for(placement).call("git.context", {
        target: { session: sessionFromWire(id) },
      });
      value = context && {
        repoRoot: displayPath(context.repoRoot),
        worktreePath: displayPath(context.worktreePath),
        worktreeName: context.worktreeName,
        isWorktree: context.isWorktree,
        branch: context.branch,
        repoIconPath: context.repoIconPath ?? null,
      };
    } catch (err) {
      this.logger.warn(
        { agentId: id, err },
        "Git context probe failed; marking stale and continuing."
      );
      // A concurrent workspace change probes its own checkout.
      await this.pool.query(
        `UPDATE agents SET git_context_stale = true, git_context_updated_at = NOW()
         WHERE id = $1 AND workspace_path IS NOT DISTINCT FROM $2`,
        [id, agent.workspacePath]
      );
      return;
    }

    if (
      opts.publishIfChanged &&
      !agent.gitContextStale &&
      sameGitContext(agent.gitContext, value)
    ) {
      return;
    }

    // The probe ran against the workspace read above; a set_workspace that
    // landed meanwhile has probed its own, so this result no longer applies.
    const probedWorkspace = agent.workspacePath;

    const written = await this.pool.query(
      `
      UPDATE agents
      SET git_context = $2::jsonb,
          git_context_stale = false,
          git_context_updated_at = NOW()
      WHERE id = $1 AND workspace_path IS NOT DISTINCT FROM $3
      `,
      [id, value ? JSON.stringify(value) : null, probedWorkspace]
    );
    if ((written.rowCount ?? 0) > 0) {
      const updated = await this.getAgent(id);
      if (updated) {
        this.streamRecorder.updateCwd(id, agentStreamDirectory(updated));
        if (opts.publishIfChanged) this.eventBus.publish(updated);
      }
    }
  }

  /**
   * Move an agent and its live children (by `parentAgentId`) between projects.
   * A child renders inside its parent's card, so it always shares the parent's
   * project: moving only the parent left its children behind in the old
   * project, invisible under the parent's filter. `child: false` launches carry
   * no parent and keep their own membership.
   */
  async setProject(id: string, projectId: string | null): Promise<AgentRecord> {
    const current = await this.getRequiredAgent(id);
    // An orphan (archived parent) renders as its own card and moves alone.
    if (current.parentAgentId && (await this.getAgent(current.parentAgentId)))
      throw new AgentError(
        "A child agent stays in its parent's project. Move the parent instead.",
        409
      );
    if (
      projectId &&
      !(
        await this.pool.query("SELECT id FROM projects WHERE id=$1", [
          projectId,
        ])
      ).rowCount
    )
      throw new AgentError("Project not found.", 404);
    const moved = await this.pool.query<{ id: string }>(
      `WITH RECURSIVE tree AS (
         SELECT id FROM agents WHERE id = $1
         UNION
         SELECT a.id FROM agents a JOIN tree t ON a.parent_agent_id = t.id
         WHERE a.deleted_at IS NULL
       )
       UPDATE agents SET project_id = $2, updated_at = now()
       WHERE id IN (SELECT id FROM tree)
         AND project_id IS DISTINCT FROM $2
       RETURNING id`,
      [id, projectId]
    );
    for (const { id: movedId } of moved.rows) {
      if (movedId === id) continue;
      const child = await this.getAgent(movedId);
      if (child) this.eventBus.publish(child);
    }
    const agent = await this.getRequiredAgent(id);
    this.eventBus.publish(agent);
    return agent;
  }

  /**
   * Point the agent's workspace at the directory it now works in, or back at
   * its launch worktree/cwd with `path: null`. The agent's runner validates
   * the folder as the agent's account and records it in its binding
   * (`workspace.select`), so its reads, commands and Git context follow;
   * the comparison base is settled here by one policy. Archive ownership
   * stays with the launch checkout.
   */
  async setWorkspace(
    id: string,
    input: { path: string | null; baseBranch?: string | null }
  ): Promise<AgentRecord> {
    return this.serializeLifecycle(id, async () => {
      const agent = await this.getRequiredAgent(id);
      const resolved = await settleWorkspace(
        agent,
        input,
        this.workspaceProbes(agent)
      ).catch((error: unknown) => {
        throw selectionError(error);
      });
      await this.pool.query(
        `UPDATE agents
         SET workspace_path = $2, workspace_base_branch = $3, updated_at = NOW()
         WHERE id = $1`,
        [id, resolved.path, resolved.baseBranch]
      );
      await this.populateGitContext(id);
      this.diffStatsRefresher?.clear(id);
      void this.diffStatsRefresher?.signal(id);

      // Read back rather than trusting `resolved`: an overlapping call may
      // have landed after this one's UPDATE, and the recorder follows the row.
      const updated = await this.getRequiredAgent(id);
      this.streamRecorder.setCwd(id, agentStreamDirectory(updated));
      this.eventBus.publish(updated);
      return updated;
    });
  }

  /** `set_workspace`'s machine questions, asked of the agent's runner. */
  private workspaceProbes(agent: AgentRecord): WorkspaceProbes {
    const { directory, placement } = checkoutRunners(
      this.checkoutReadRunners(),
      agent
    );
    const runner = directory.for(placement);
    const session = sessionFromWire(agent.id);
    return {
      async select(path) {
        const selected = await runner.call("workspace.select", {
          session,
          path: path === null ? null : pathFromWire(path),
        });
        // Enrolled runners answer without `git`, with the repository root;
        // older builds with neither.
        const repoRoot =
          selected.git !== undefined
            ? (selected.git?.repoRoot ?? null)
            : selected.repositoryRoot;
        return {
          path: displayPath(selected.path),
          moved: selected.moved,
          repoRoot: repoRoot ? displayPath(repoRoot) : repoRoot,
        };
      },
      async launchRepoRoot() {
        const context = await runner.call("git.context", {
          target: { session, checkout: "launch" },
        });
        return context && displayPath(context.repoRoot);
      },
      async defaultBranch(dir) {
        const { branch } = await runner.call("git.defaultBranch", {
          target: { path: pathFromWire(dir) },
        });
        return branch;
      },
    };
  }

  /**
   * The agent's effective comparison base (see `agentComparisonBase`), sent
   * explicitly to the local and runner executors. Runner sessions read their
   * launch checkout; a borrowed checkout inherits its owner's.
   */
  async comparisonBase(
    agent: ComparisonBaseAgent & { id: string },
    use: ComparisonUse
  ): Promise<string | null> {
    let launch: RunnerRepository["checkout"] | null = null;
    if (!agent.workspacePath) {
      const { rows } = await this.pool.query<{
        runner_repository: RunnerRepository | null;
      }>(
        "SELECT owner.runner_repository FROM agents a JOIN agents owner ON owner.id = COALESCE(a.runner_worktree_owner, a.id) WHERE a.id = $1",
        [agent.id]
      );
      launch = rows[0]?.runner_repository?.checkout ?? null;
    }
    return agentComparisonBase(agent, use, launch, this.checkoutReadRunners());
  }

  viewCheckout(
    agent: AgentRecord,
    query: Extract<CheckoutView, { kind: "fileDiff" }>
  ): Promise<FileDiffResponse | null>;
  viewCheckout(agent: AgentRecord, query: CheckoutView): Promise<unknown>;
  async viewCheckout(
    agent: AgentRecord,
    query: CheckoutView
  ): Promise<unknown> {
    const base =
      "baseBranch" in query && query.baseBranch === null
        ? await this.comparisonBase(agent, "changes")
        : null;
    return readAgentView(agent, query, this.checkoutReadRunners(), base);
  }

  async inspectCheckout(
    agent: AgentRecord,
    query: CheckoutQuery
  ): Promise<CheckoutReply> {
    if (query.kind === "changes" && query.baseBranch === null)
      query = {
        ...query,
        baseBranch: await this.comparisonBase(agent, "review"),
      };
    return inspectAgentCheckout(agent, query, this.checkoutReadRunners());
  }

  /**
   * Create an agent. By default the call returns once the agent is running
   * (jobs, templates and MCP launches want the outcome). With
   * `detachLaunch`, it returns as soon as the row exists in `creating` and
   * the workspace and host come up in the background, reporting progress
   * through the agent's setup phase and workspace block: what the UI wants,
   * since it shows the agent while it starts.
   */
  async createAgent(
    input: CreateAgentInput,
    options: CreateAgentOptions = {}
  ): Promise<AgentRecord> {
    input = { ...input };
    const target = await this.resolveCreateTarget(input, options);
    const admission = this.admitCreateTarget(input, target);
    const { p, prepared, taskPersona, taskPersonaBody, existingCheckoutKey } =
      await this.prepareCreate(input, options, target, admission);
    const release = () => {
      if (
        existingCheckoutKey &&
        this.existingCheckoutClaims.get(existingCheckoutKey)?.id === p.id
      )
        this.existingCheckoutClaims.delete(existingCheckoutKey);
    };
    let admit = () => {};
    let deny = (_error: unknown) => {};
    if (existingCheckoutKey) {
      const holder = this.existingCheckoutClaims.get(existingCheckoutKey);
      if (holder) {
        await holder.admission;
        throw occupiedBranch(p.checkout!.branch!, holder);
      }
      const admission = new Promise<void>((resolve, reject) => {
        admit = resolve;
        deny = reject;
      });
      void admission.catch(() => {});
      this.existingCheckoutClaims.set(existingCheckoutKey, {
        id: p.id,
        name: p.name,
        admission,
      });
    }
    try {
      if (existingCheckoutKey)
        await this.assertExistingCheckoutAvailable(existingCheckoutKey);
      return await this.finishCreate(
        input,
        options,
        target,
        { p, prepared, taskPersona, taskPersonaBody, existingCheckoutKey },
        release,
        admit
      );
    } catch (error) {
      deny(error);
      release();
      throw error;
    }
  }

  private async finishCreate(
    input: CreateAgentInput,
    options: CreateAgentOptions,
    target: Awaited<ReturnType<AgentManager["resolveCreateTarget"]>>,
    {
      p,
      prepared,
      taskPersona,
      taskPersonaBody,
    }: Awaited<ReturnType<AgentManager["prepareCreate"]>>,
    release: () => void,
    admit: () => void
  ): Promise<AgentRecord> {
    const { directory, worktree, repository, preparation, owner } = prepared;
    // A local worktree request commits with its row, without touching Git,
    // so Start can finish it after a restart; as the enrolled runner's.
    await this.insertAgentRecord(
      p,
      input,
      target.placement,
      repository,
      preparation,
      owner,
      directory && worktree ? localPreparation(directory, worktree) : null
    );

    admit();

    const createdAgent = await this.getAgent(p.id);
    if (createdAgent) {
      for (const listener of this.agentCreatedListeners) {
        try {
          listener(createdAgent);
        } catch {
          /* listener errors must not break creation */
        }
      }
    }

    let initialFiles: SeededFile[] = [];
    if (input.initialFiles && input.initialFiles.length > 0) {
      try {
        initialFiles = await seedInitialFiles(
          this.pool,
          p.id,
          p.filesDir,
          input.initialFiles
        );
      } catch (error) {
        await this.pool
          .query("DELETE FROM agents WHERE id = $1", [p.id])
          .catch(() => {});
        await removeDeliveryDirectory(p.filesDir).catch(() => {});
        throw error;
      }
    }
    if (!input.name?.trim()) {
      void nameNewSession(this.pool, p.id, namingContext(input), async () => {
        const updated = await this.getAgent(p.id);
        if (updated) this.eventBus.publish(updated);
      }).catch(() => {
        /* Naming must never affect launch. */
      });
    }
    // The launch post is the first turn's envelope, so a launch that carries
    // a prompt waits for the post to be durable before the engine starts.
    // It is written once the workspace is ready rather than up front, so the
    // feed reads setup → launch message → first turn. Job runs keep Chat
    // quiet; their prompt goes as the first turn as-is.
    const recorder = this.launchContextRecorder;
    const wantsEnvelope = recorder !== null && !input.jobRunId;
    const launchContextInput = recorder
      ? this.launchContextInput(p, input, initialFiles)
      : null;
    let launchContextWrite: Promise<void> = Promise.resolve();
    const resolveLaunchPost = async (): Promise<ChatLaunchPost | null> => {
      if (!recorder || !launchContextInput) return null;
      if (wantsEnvelope) {
        return this.resolveDurableLaunchPost(
          recorder,
          p.id,
          launchContextInput
        );
      }
      launchContextWrite = this.recordLaunchContextDetached(
        recorder,
        p.id,
        launchContextInput
      );
      return null;
    };

    if (options.ownerReview)
      this.ownerReviewAttempts.set(p.id, options.ownerReview);
    const launch = this.launchAgent({
      id: p.id,
      type: p.type,
      originalCwd: p.originalCwd,
      directory,
      worktree,
      preparation,
      initialPrompt: input.initialPrompt,
      initialFiles,
      startupReferences: input.startupReferences ?? [],
      resolveLaunchPost,
      jobRunId: input.jobRunId,
      beforeLaunch: options.beforeLaunch,
      preparePersona:
        taskPersona && options.detachLaunch
          ? async () => {
              const body = await taskPersonaBody();
              const result = await this.pool.query(
                "UPDATE agents SET agent_args = $2::jsonb, updated_at = NOW() WHERE id = $1 AND status = 'creating' RETURNING id",
                [
                  p.id,
                  JSON.stringify([...p.agentArgs, PERSONA_CONTEXT_ARG, body]),
                ]
              );
              if (!result.rowCount)
                throw new AgentError("Agent launch was cancelled.", 409);
            }
          : undefined,
    });

    void launch.finally(release).catch(() => {});

    if (options.detachLaunch) {
      // launchAgent already put the row in its failure state; the rejection
      // has nowhere else to go.
      launch.catch((error: unknown) => {
        this.logger.warn({ err: error, agentId: p.id }, "Agent launch failed");
      });
      void launchContextWrite;
      return (await this.getAgent(p.id)) as AgentRecord;
    }
    await launch;
    await launchContextWrite;
    return (await this.getAgent(p.id)) as AgentRecord;
  }

  /**
   * The launch context as the recorder wants it, built once so the critical
   * path and the detached path cannot describe the same launch differently.
   *
   * Only an explicit `launchedByAgentId` attributes the post to an agent —
   * the agent-authenticated launch paths set it. `parentAgentId` is never
   * used for attribution: the create route accepts it from the request body.
   */
  private launchContextInput(
    p: PreparedCreateInputs,
    input: CreateAgentInput,
    initialFiles: Array<{ fileId: number }>
  ): LaunchContextInput {
    return {
      agentId: p.id,
      text: input.launchContext?.prompt,
      files: initialFiles.map((file) => ({ fileId: file.fileId })),
      links: input.launchContext?.links ?? [],
      launchedByAgentId: input.launchedByAgentId ?? null,
    };
  }

  /**
   * Resolve *and* write the launch post before the CLI command is built,
   * for the one case where the first turn will name it.
   *
   * An envelope naming a row that does not exist points the agent's replies
   * at nothing, so a durable insert is the precondition for using one: the
   * resolve and the write are each awaited under their own bound, and
   * anything short of a written row — a rejection, a timeout, an id already
   * taken — returns null and the agent launches with the plain startup
   * prompt and no post. That pair can never disagree. A write that lands
   * after its bound still lands; it is simply not named in the first turn.
   */
  private async resolveDurableLaunchPost(
    recorder: LaunchContextRecorder,
    agentId: string,
    context: LaunchContextInput
  ): Promise<ChatLaunchPost | null> {
    const resolve = recorder
      .prepareLaunchContext(context)
      .catch((error: unknown) => {
        this.logger.warn(
          { err: error, agentId },
          "chat: failed to resolve launch context; launching without it"
        );
        return null;
      });
    const prepared = await withTimeout(
      resolve,
      LAUNCH_CONTEXT_RESOLVE_TIMEOUT_MS
    );
    if (prepared === TIMED_OUT) {
      this.logger.warn(
        { agentId, timeoutMs: LAUNCH_CONTEXT_RESOLVE_TIMEOUT_MS },
        "chat: launch context did not resolve in time; launching without it"
      );
      return null;
    }
    if (!prepared) return null;
    const write = Promise.resolve()
      .then(() => prepared.record())
      .then(
        () => true,
        (error: unknown) => {
          this.logger.warn(
            { err: error, agentId },
            "chat: failed to record launch context; launching without the Chat envelope"
          );
          return false;
        }
      );
    const written = await withTimeout(write, LAUNCH_CONTEXT_WRITE_TIMEOUT_MS);
    if (written === TIMED_OUT) {
      this.logger.warn(
        { agentId, timeoutMs: LAUNCH_CONTEXT_WRITE_TIMEOUT_MS },
        "chat: launch post was not written in time; launching without the Chat envelope"
      );
      return null;
    }
    if (!written) return null;
    return {
      messageId: prepared.id,
      attachmentLines: prepared.attachmentLines,
      ...(prepared.images?.length ? { images: prepared.images } : {}),
    };
  }

  /**
   * Put the launch context at the top of the Chat feed without holding the
   * launch, for every launch whose first turn will not name it: the flag
   * off, a job run, or an inert runtime. Resolving and writing both run
   * alongside the runtime start, a failure is logged and never fails the
   * launch (the prompt still reaches the CLI), and the returned promise
   * settles after at most `LAUNCH_CONTEXT_WRITE_TIMEOUT_MS` so a slow or
   * hung Chat write cannot hold the agent start. A write that outlives the
   * wait still lands (and announces itself) whenever it completes.
   */
  private recordLaunchContextDetached(
    recorder: LaunchContextRecorder,
    agentId: string,
    context: LaunchContextInput
  ): Promise<void> {
    const write = Promise.resolve()
      .then(async () => {
        const prepared = await recorder.prepareLaunchContext(context);
        if (prepared) await prepared.record();
      })
      .then(
        () => "written" as const,
        (error: unknown) => {
          this.logger.warn(
            { err: error, agentId },
            "chat: failed to record launch context"
          );
          return "failed" as const;
        }
      );
    return withTimeout(write, LAUNCH_CONTEXT_WRITE_TIMEOUT_MS).then(
      (outcome) => {
        if (outcome === TIMED_OUT) {
          this.logger.warn(
            { agentId, timeoutMs: LAUNCH_CONTEXT_WRITE_TIMEOUT_MS },
            "chat: launch context write still pending; launch continues without it"
          );
        }
      }
    );
  }

  private async resolveCreateTarget(
    input: CreateAgentInput,
    options: CreateAgentOptions
  ) {
    const { useWorktreeOf } = options;
    const hasPersonaBody = Boolean(options.taskPersonaBody);
    let checkoutOwner: AgentRecord | null = null;
    if (useWorktreeOf !== undefined) {
      const candidate = await this.getAgent(useWorktreeOf);
      const ownerWorkdir = candidate ? reviewerWorkspace(candidate) : undefined;
      if (
        options.expectedWorkspace !== undefined &&
        options.expectedWorkspace !== ownerWorkdir
      )
        throw new AgentError(
          "The reviewer workspace changed before retry.",
          409
        );
      const decision = admitLaunch({
        phase: "sharedBinding",
        input,
        owner:
          candidate &&
          (!input.placement || sameRunner(input.placement, candidate.placement))
            ? candidate
            : null,
        ownerWorkdir,
        hasPersonaBody,
      });
      if (!decision.ok)
        throw new AgentError(decision.message, decision.statusCode);
      const { owner, parentId } = decision;
      checkoutOwner = owner;
      const displayParent =
        parentId === undefined || parentId === owner.id
          ? owner
          : await this.getAgent(parentId);
      if (!displayParent || displayParent.projectId !== owner.projectId)
        throw new AgentError(
          "Display parent must belong to the requester's project.",
          400
        );
      input.cwd = reviewerWorkspace(owner);
      input.useWorktree = false;
      input.projectId = owner.projectId;
    }
    let projectRoot: string | undefined;
    let projectRepository: string | null = null;
    if (input.templateId) {
      const template = (
        await this.pool.query("SELECT project_id FROM templates WHERE id=$1", [
          input.templateId,
        ])
      ).rows[0];
      if (!template) throw new AgentError("Template not found.", 404);
      if (!input.parentAgentId) {
        // A projectless template may launch into a project; a project's
        // template only into its own.
        if (
          template.project_id !== null &&
          input.projectId !== undefined &&
          input.projectId !== template.project_id
        )
          throw new AgentError("Template and project must match.", 400);
        input.projectId = template.project_id ?? input.projectId ?? null;
      }
    }
    const parent = input.parentAgentId
      ? await this.getAgent(input.parentAgentId)
      : null;
    if (input.parentAgentId) input.projectId = parent?.projectId ?? null;
    // A folder the launcher named is on the launcher's runner: the launch
    // takes the launcher's session location, never one the path implies.
    let folder: string | undefined;
    if (
      input.launcherFolder !== undefined &&
      input.launchedByAgentId &&
      !checkoutOwner
    ) {
      const by =
        input.launchedByAgentId === parent?.id
          ? parent
          : await this.getAgent(input.launchedByAgentId);
      if (!by) throw new AgentError("Launching agent not found.", 404);
      if (!supportsDirectory(by.placement, this.directory)) {
        input.placement = by.placement;
        folder = input.launcherFolder;
        input.cwd = by.cwd;
      }
    }
    const placement =
      checkoutOwner?.placement ??
      input.placement ??
      parent?.placement ??
      defaultRunnerPlacement();
    const location = runnerIdForPlacement(placement);
    const directorySource = supportsDirectory(placement, this.directory);
    // The launcher's folder is its session's, a child's or not; a template's
    // own checkout (it names a repository) is not (T36).
    const launcherId = input.launchedByAgentId ?? input.parentAgentId;
    // A launch from a project starts from the project, never its launcher.
    const fromProject = input.fromProject === true && !checkoutOwner;
    const launcher =
      launcherId &&
      !fromProject &&
      !(input.templateId !== undefined && input.repository !== undefined)
        ? launcherId === parent?.id
          ? parent
          : await this.getAgent(launcherId)
        : null;
    // Repository-source Local launches share the same session binding model
    // as enrolled launches. Plain directory receipts stay on the native path.
    const localOwner = directorySource
      ? (checkoutOwner ??
        (input.launcherFolder === undefined &&
        launcher &&
        (!input.cwd ||
          input.cwd === launcher.cwd ||
          input.cwd === reviewerWorkspace(launcher)) &&
        sameRunner(placement, launcher.placement)
          ? launcher
          : null))
      : null;
    const localOwnerPreparation = localOwner
      ? await this.localPreparation(localOwner.id)
      : null;
    const localSessionSource = Boolean(
      localOwnerPreparation &&
      ("repository" in localOwnerPreparation.source ||
        "session" in localOwnerPreparation.source)
    );
    if (
      (!directorySource || localSessionSource) &&
      launcher &&
      folder === undefined &&
      sameRunner(placement, launcher.placement)
    ) {
      checkoutOwner ??= launcher;
      // An independent agent belongs to its folder's project.
      if (!input.parentAgentId) input.projectId = checkoutOwner.projectId;
      input.cwd = checkoutOwner.cwd;
    }
    // An independent cross-runner launch onto a runner without bare folders
    // inherits the launcher's project the same way a child launch does.
    if (
      !directorySource &&
      !input.projectId &&
      !input.parentAgentId &&
      !checkoutOwner &&
      launcher &&
      folder === undefined &&
      input.repository === undefined
    ) {
      input.projectId = launcher.projectId;
    }
    // The named folder, resolved on that runner as its account with main's
    // rules and errors, before anything is recorded.
    const launcherDirectory =
      folder === undefined
        ? undefined
        : launchDirectory(await this.resolveLaunchPath(placement, folder));
    // A launch that names a repository and no project joins that
    // repository's project, as a local folder joins the project it matches;
    // a named folder joins its checkout's repository's project (D8).
    if (
      !directorySource &&
      !input.projectId &&
      !input.parentAgentId &&
      !checkoutOwner
    )
      input.projectId =
        (await this.repositoryProject(
          launcherDirectory
            ? launcherDirectory.origin && { url: launcherDirectory.origin }
            : input.repository
        )) ?? undefined;
    if (input.projectId) {
      const project = (
        await this.pool.query<{
          repo_root: string | null;
          repository: string | null;
        }>("SELECT repo_root, repository FROM projects WHERE id=$1", [
          input.projectId,
        ])
      ).rows[0];
      if (!project) throw new AgentError("Project not found.", 404);
      projectRoot = project.repo_root ?? undefined;
      projectRepository = project.repository;

      // A direct project launch starts at the project root. Children keep
      // the folder selected by the parent launch, unless launched from it.
      if (
        directorySource &&
        (!input.parentAgentId || fromProject) &&
        projectRoot
      ) {
        input.cwd = projectRoot;
      }
    }
    const repositorySource =
      localSessionSource ||
      Boolean(
        directorySource &&
        input.projectId &&
        projectRepository &&
        !projectRoot &&
        !input.cwd &&
        (!input.parentAgentId || fromProject)
      );
    const unscoped = !input.projectId && !input.parentAgentId;
    // Membership inherited from a parent (including no project) and
    // explicit/template selections remain authoritative.
    let directory: LaunchDirectory | null | undefined =
      !directorySource || repositorySource ? null : undefined;
    if (directorySource && unscoped) {
      const projects = (
        await this.pool.query(
          'SELECT id, name, repo_root AS "repoRoot", extra_roots AS "extraRoots" FROM projects'
        )
      ).rows;
      // One call on the launch's runner: the folder, and with projects its
      // project root and each root's canonical path (no Git for roots).
      const roots: string[] = projects.flatMap(
        (project: { repoRoot: string | null; extraRoots?: string[] | null }) =>
          [project.repoRoot, ...(project.extraRoots ?? [])].filter(
            (root): root is string => Boolean(root)
          )
      );
      const resolved = await this.resolveLaunchPath(
        placement,
        input.cwd,
        projects.length ? { projectRoot: true, canonical: roots } : {}
      );
      directory = launchDirectory(resolved);
      // Git's own failure, as main's project matching lets it escape.
      if (resolved.projectRootError !== undefined)
        throw new Error(resolved.projectRootError);
      const canonical = new Map(
        roots.map((root, at) => {
          const found = resolved.canonical?.[at];
          return [root, found ? displayPath(found) : null] as const;
        })
      );
      const matches = await matchProjectIdentity(
        directory.canonicalPath,
        resolved.projectRoot
          ? displayPath(resolved.projectRoot)
          : directory.canonicalPath,
        projects,
        async (candidate) => canonical.get(candidate) ?? null
      );
      if (matches.length > 1)
        throw new AgentError(
          `Multiple projects match this directory. Choose a project: ${matches.map((p) => `${p.name} (${p.id})`).join(", ")}.`,
          409
        );
      // Do not replace cwd with the primary checkout: it may be a worktree
      // or a deliberately selected subdirectory.
      if (matches.length === 1) input.projectId = matches[0]!.id;
    }
    return {
      placement,
      location,
      directorySource,
      directory,
      launcherDirectory,
      projectRoot,
      projectRepository,
      repositorySource,
      checkoutOwner,
    };
  }

  /** The project for a launch's repository URL; at most one (unique index). */
  private async repositoryProject(repository: unknown) {
    let url: string | undefined;
    try {
      url = parseRepositoryTarget(repository ?? {}).url;
    } catch {
      return null; // Admission reports an invalid repository.
    }
    if (!url) return null;
    const { rows } = await this.pool.query<{ id: string }>(
      "SELECT id FROM projects WHERE repository = $1",
      [projectRepositoryUrl(url)]
    );
    return rows[0]?.id ?? null;
  }

  private admitCreateTarget(
    input: CreateAgentInput,
    {
      placement,
      location,
      directorySource,
      checkoutOwner,
      projectRepository,
      repositorySource,
      launcherDirectory,
    }: Awaited<ReturnType<AgentManager["resolveCreateTarget"]>>
  ) {
    const runner = this.directory.for(placement);
    const held = Boolean(
      location &&
      this.holds?.isHeld(location) &&
      runner.connection.epoch > 0 &&
      this.directory.permitsAgentMcp(location)
    );
    const projectSource = Boolean(
      (!directorySource || repositorySource) &&
      !checkoutOwner &&
      !launcherDirectory
    );
    const borrowed = Boolean(
      (!directorySource || repositorySource) &&
      checkoutOwner &&
      input.useWorktree === false
    );
    const admission = admitLaunch({
      phase: "manager",
      repositoryWorkspace: !directorySource || repositorySource,
      input: checkoutOwner
        ? { ...input, repository: undefined }
        : projectSource
          ? {
              ...input,
              repository:
                input.repository &&
                typeof input.repository === "object" &&
                "checkout" in input.repository
                  ? { checkout: input.repository.checkout }
                  : {},
            }
          : input,
      available:
        directorySource ||
        ((runner.connection.state === "ready" || held) &&
          this.config.agentRuntime === "acp"),
    });
    if (!admission.ok)
      throw new AgentError(admission.message, admission.statusCode);
    if (projectSource && !projectRepository)
      throw new AgentError(
        input.projectId
          ? "The project has no linked repository."
          : "Choose a project to launch on this runner.",
        400
      );
    const repository = admission.repository;
    if (repository && !repository.url && projectRepository)
      repository.url = projectRepository;
    if (repository && !repository.url && !checkoutOwner)
      throw new AgentError(
        "Enter a repository URL or select a project with a repository origin.",
        400
      );
    if (repository?.checkout) input.useWorktree = false;
    return {
      projectSource,
      repository,
      borrowed,
    };
  }

  private async prepareCreate(
    input: CreateAgentInput,
    options: CreateAgentOptions,
    {
      directory: resolvedDirectory,
      launcherDirectory,
      location,
      directorySource,
      placement,
      projectRoot,
      projectRepository,
      repositorySource,
      checkoutOwner,
    }: Awaited<ReturnType<AgentManager["resolveCreateTarget"]>>,
    {
      projectSource,
      repository,
      borrowed,
    }: ReturnType<AgentManager["admitCreateTarget"]>
  ) {
    const taskPersona = Boolean(input.persona && input.role !== "review");
    const taskPersonaBody = async () =>
      options.taskPersonaBody ??
      (
        await resolvePersona(
          // An agent's launch from its session reads that checkout, as main
          // reads the folder.
          checkoutOwner && input.launchedByAgentId
            ? personaScopeFor({ manager: this, agent: checkoutOwner })
            : launchPersonaScope(this, {
                placement,
                cwd: input.cwd,
                projectRoot,
                repository: projectRepository,
                source: input.personaSource,
              }),
          input.persona!,
          "task"
        )
      ).body;
    if (taskPersona && !options.detachLaunch) {
      const body = await taskPersonaBody();
      input = {
        ...input,
        agentArgs: [...(input.agentArgs ?? []), PERSONA_CONTEXT_ARG, body],
      };
    }
    const directory =
      resolvedDirectory === undefined
        ? await this.launchDirectory(placement, input.cwd)
        : resolvedDirectory;
    // An explicitly selected plain-folder project does not default to a worktree.
    if (
      directory?.git.status === "ok" &&
      directory.git.value === null &&
      projectRoot &&
      (!input.parentAgentId || input.fromProject) &&
      input.useWorktree === undefined
    )
      input.useWorktree = false;
    const sourceCheckout =
      checkoutOwner &&
      (!directorySource || repositorySource) &&
      input.useWorktree !== false &&
      input.pullRequest
        ? await runnerDirectory(this.checkoutReadRunners(), checkoutOwner)
            .for(checkoutOwner.placement)
            .call("workspace.describe", {
              session: sessionFromWire(checkoutOwner.id),
            })
            .catch((error: unknown) => {
              throw selectionError(error);
            })
        : undefined;
    const origin =
      sourceCheckout?.origin ??
      repository?.url ??
      projectRepository ??
      undefined;
    const pullRequestHead = (target: PullRequestTarget, cwd?: string) =>
      runnerDirectory(this.checkoutReadRunners())
        .for(placement)
        .call("github.pr.head", {
          ...target,
          ...(cwd !== undefined && { cwd: pathFromWire(cwd) }),
        });
    const selectedDirectory = launcherDirectory ?? directory;
    const defaultCheckoutBranch = async () => {
      const target = checkoutOwner
        ? {
            session: sessionFromWire(checkoutOwner.id),
            checkout: "current" as const,
          }
        : selectedDirectory
          ? { path: pathFromWire(selectedDirectory.canonicalPath) }
          : origin && input.createNewBranch === false
            ? { repository: origin }
            : null;
      if (!target) return undefined;
      const result = await runnerDirectory(
        this.checkoutReadRunners(),
        checkoutOwner ?? undefined
      )
        .for(placement)
        .call("git.defaultBranch", { target });
      return result.branch ?? result.currentBranch ?? undefined;
    };
    const checkoutContext = selectedDirectory
      ? {
          defaultBranch: defaultCheckoutBranch,
          ...(selectedDirectory.git.status === "ok" &&
            selectedDirectory.git.value && {
              repository: async () => selectedDirectory.origin ?? undefined,
              pullRequestHead: (target: PullRequestTarget) =>
                pullRequestHead(target, selectedDirectory.canonicalPath),
              forkPullRequests: false,
            }),
        }
      : {
          ...((checkoutOwner || (origin && input.createNewBranch === false)) &&
            (!directorySource || repositorySource) && {
              defaultBranch: defaultCheckoutBranch,
            }),
          ...(origin &&
            (!directorySource || repositorySource) && {
              repository: async () => origin,
              pullRequestHead,
              ...(checkoutOwner && { forkPullRequests: false }),
            }),
        };
    // Remember the icon of the folder the launch reads, before a managed
    // worktree can change the agent's effective cwd (main's warm-up). A
    // launch with no folder to read yet warms up once its session exists.
    if (directory)
      await folderIconPath(
        this.pool,
        this.checkoutReadRunners(),
        placement,
        directory.cwd
      );
    const p = await this.prepareCreateInputs(
      input,
      directory?.cwd ?? input.cwd,
      checkoutContext,
      !directory
    );
    const worktree = p.checkout
      ? toLocalWorktreeRequest(p.checkout, p.name, input.worktreeLocation)
      : null;
    let runnerRepository =
      repository?.url && repository.checkout
        ? { url: repository.url, checkout: repository.checkout }
        : null;
    let preparation: WorkspacePreparation | null = null;
    if (launcherDirectory) {
      // The request a local launch from that folder records, prepared on
      // the child's own session before its host starts.
      preparation = localPreparation(launcherDirectory, worktree);
    } else if (checkoutOwner && (!directorySource || repositorySource)) {
      preparation = {
        source: { session: sessionFromWire(checkoutOwner.id) },
        ...(worktree && { worktree: runnerWorktree(worktree) }),
        copyIgnored: [...WORKTREE_LOCAL_CONFIG_FILES],
        installDependencies: true,
      };
    } else if (
      origin &&
      (!directorySource || repositorySource) &&
      !borrowed &&
      (p.checkout || projectSource || input.projectId)
    ) {
      const checkout =
        p.checkout?.source === "pullRequest"
          ? {
              kind: "pr" as const,
              branch: p.checkout.branch,
              number: pullRequestTarget(input.pullRequest!, origin).number,
            }
          : p.checkout
            ? toRunnerCheckout(p.checkout)
            : (runnerRepository?.checkout ?? { kind: "default" as const });
      runnerRepository = { url: origin, checkout };
      preparation = {
        source: { repository: origin, checkout },
        copyIgnored: [...WORKTREE_LOCAL_CONFIG_FILES],
        installDependencies: true,
      };
    }
    await ensureDeliveryDirectory(p.filesDir);
    return {
      p,
      taskPersona,
      taskPersonaBody,
      existingCheckoutKey:
        p.checkout &&
        !p.checkout.createNewBranch &&
        p.checkout.source !== "pullRequest" &&
        p.checkout.branch &&
        origin
          ? JSON.stringify([
              runnerIdForPlacement(placement),
              origin,
              p.checkout.branch,
            ])
          : null,
      prepared: {
        directory,
        worktree,
        preparation,
        repository: runnerRepository,
        owner: borrowed ? checkoutOwner?.id : undefined,
      },
    };
  }

  private async assertExistingCheckoutAvailable(key: string) {
    const [runner, repository, branch] = JSON.parse(key) as [
      string,
      string,
      string,
    ];
    const {
      rows: [holder],
    } = await this.pool.query<{ id: string; name: string }>(
      `WITH RECURSIVE sources AS (
          SELECT id AS holder_id, name AS holder_name, id AS source_id,
                 runner_repository AS repository, runner_preparation AS preparation
          FROM agents WHERE deleted_at IS NULL AND runner_id = $1
            AND worktree_branch = $3 AND worktree_path IS NOT NULL
          UNION
          SELECT s.holder_id, s.holder_name, a.id, a.runner_repository, a.runner_preparation
          FROM sources s JOIN agents a ON a.id = s.preparation #>> '{source,session}'
          WHERE s.repository IS NULL
        ) SELECT holder_id AS id, holder_name AS name FROM sources
          WHERE repository->>'url' = $2 LIMIT 1`,
      [runner, repository, branch]
    );
    if (holder) throw occupiedBranch(branch, holder);
  }

  private async prepareCreateInputs(
    input: CreateAgentInput,
    originalCwd: string,
    checkoutContext: Omit<
      Parameters<typeof resolveCheckoutIntent>[1],
      "id" | "name"
    >,
    engineValidatesModel: boolean
  ): Promise<PreparedCreateInputs> {
    const id = this.newAgentId();
    const type: AgentType = input.type ?? "claude";
    // Callers checked the target's catalog; a runner engine rechecks at launch.
    const effort = validateAgentEffort(
      type,
      input.effort,
      input.model,
      engineValidatesModel ? { models: null } : undefined
    );
    const speed = validateAgentSpeed(type, input.speed);
    const role: AgentRole = input.role ?? "standard";
    const fullAccess = type === "opencode" || (input.fullAccess ?? false);
    const fullAccessArg =
      type === "claude"
        ? CLAUDE_FULL_ACCESS_ARG
        : type === "codex"
          ? CODEX_FULL_ACCESS_ARG
          : null;
    const agentArgs =
      fullAccess && fullAccessArg
        ? Array.from(new Set([...(input.agentArgs ?? []), fullAccessArg]))
        : (input.agentArgs ?? []);
    const name = input.name?.trim() || `agent-${id.slice(-6)}`;
    const filesDir = path.join(this.config.filesRoot, id);
    let intent: Awaited<ReturnType<typeof resolveCheckoutIntent>>;
    try {
      intent = await resolveCheckoutIntent(input, {
        id,
        name,
        ...checkoutContext,
      });
    } catch (err) {
      if (
        err instanceof GitWorktreeError ||
        err instanceof CheckoutIntentError
      ) {
        throw new AgentError(err.message, err.statusCode);
      }
      throw err;
    }

    // The engine mints the ACP session id at launch; a caller-supplied one
    // is a session to resume.
    const cliSessionId = input.cliSessionId ?? null;
    const initialSetupPhase: SetupPhase = intent.checkout
      ? "worktree"
      : "session";

    return {
      id,
      type,
      role,
      name,
      originalCwd,
      filesDir,
      agentArgs,
      model: input.model,
      effort,
      speed,
      fullAccess,
      ...intent,
      cliSessionId,
      initialSetupPhase,
    };
  }

  private async insertAgentRecord(
    p: PreparedCreateInputs,
    input: CreateAgentInput,
    placement: Placement,
    repository: RunnerRepository | null,
    preparation: WorkspacePreparation | null,
    useWorktreeOf?: string,
    /** A local launch's worktree request: no `pending`, the local child prepares it. */
    local?: WorkspacePreparation | null
  ): Promise<void> {
    await this.pool.query(
      `
      INSERT INTO agents (id, name, type, role, status, cwd, launch_cwd, files_dir, agent_args, model, full_access, setup_phase, persona, parent_agent_id, launched_by_agent_id, persona_context, review_agent_type, cli_session_id, base_branch, template_id, project_id, effort, runner_repository, runner_worktree_owner, runner_id, runner_preparation, requested_model, requested_effort, speed, updated_at)
      VALUES ($1, $2, $3, $4, 'creating', $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22::jsonb, $23, $24, $25::jsonb, $9, $21, $26, NOW())
      `,
      [
        p.id,
        p.name,
        p.type,
        p.role,
        p.originalCwd,
        p.originalCwd,
        p.filesDir,
        JSON.stringify(p.agentArgs),
        p.model ?? null,
        p.fullAccess,
        p.initialSetupPhase,
        input.persona ?? null,
        input.parentAgentId ?? null,
        input.launchedByAgentId ?? input.parentAgentId ?? null,
        input.personaContext ?? null,
        input.reviewAgentType ?? null,
        p.cliSessionId,
        p.normalizedBaseBranch ?? null,
        input.templateId ?? null,
        input.projectId ?? null,
        p.effort,
        repository
          ? JSON.stringify(repositoryRecord(placement, repository))
          : null,
        useWorktreeOf ?? null,
        runnerIdForPlacement(placement),
        preparation
          ? JSON.stringify({ ...preparation, pending: true })
          : local
            ? JSON.stringify(local)
            : null,
        p.speed,
      ]
    );
  }

  /**
   * Create the workspace, start the host, and send the first turn. Every
   * rejection lands in `failCreate` so the row never sticks in `creating`.
   */
  private async launchAgent(opts: {
    id: string;
    type: AgentType;
    originalCwd: string;
    directory: LaunchDirectory | null;
    worktree: WorktreeRequest | null;
    preparation: WorkspacePreparation | null;
    initialPrompt: string | undefined;
    initialFiles: SeededFile[];
    startupReferences: StartupReference[];
    /** Writes the launch post once the workspace is ready; see createAgent. */
    resolveLaunchPost: () => Promise<ChatLaunchPost | null>;
    jobRunId: string | undefined;
    beforeLaunch?: (agentId: string) => Promise<void>;
    /** Catalog fetches must not block the detached create response. */
    preparePersona?: () => Promise<void>;
  }): Promise<void> {
    const { id } = opts;
    let prepared: {
      agent: AgentRecord;
      workspace: { effectiveCwd: string } | null;
      chatLaunchPost: ChatLaunchPost | null;
      runnerPrepared: boolean;
    };
    try {
      const prepare = async () => {
        await opts.preparePersona?.();
        const progress = this.workspaceProgress(id, opts.type);
        // Prepared by the local runner, which binds the session to it.
        const workspace = opts.directory
          ? await prepareLocalWorkspace(
              this.directory
                .bind(await this.getRequiredAgent(id))
                .for((await this.getRequiredAgent(id)).placement),
              id,
              opts.directory,
              opts.worktree,
              progress
            ).catch(asWorktreeError)
          : null;
        if (workspace) await this.storePreparedWorkspace(id, workspace);
        const agent = await this.getRequiredAgent(id);
        const runnerId = runnerIdForPlacement(agent.placement);
        let runnerPrepared = false;
        if (opts.preparation && !(runnerId && this.holds?.isHeld(runnerId))) {
          try {
            const steps = this.runnerWorkspaceProgress(agent, true);
            try {
              await this.prepareRunnerWorkspace(
                agent,
                opts.preparation,
                false,
                steps.onEvent
              );
              runnerPrepared = true;
            } finally {
              await steps.settled();
            }
          } catch (error) {
            if (
              !(
                isUpdateFenced(error) &&
                runnerId &&
                this.holds?.isHeld(runnerId)
              )
            )
              throw error;
          }
        }
        const chatLaunchPost = await opts.resolveLaunchPost();
        await opts.beforeLaunch?.(id);
        return { agent, workspace, chatLaunchPost, runnerPrepared };
      };
      if (opts.preparation && "repository" in opts.preparation.source) {
        this.preparingRepositories.add(id);
        try {
          prepared = await this.serializeLifecycle(id, async () => {
            const current = await this.getRequiredAgent(id);
            if (current.status !== "creating")
              throw new LifecycleSuperseded(
                "The agent was archived before workspace preparation."
              );
            return prepare();
          });
        } finally {
          this.preparingRepositories.delete(id);
        }
      } else {
        prepared = await prepare();
      }
    } catch (error) {
      return this.failLaunch(id, error);
    }
    await this.continueLaunch(id, {
      agent: prepared.agent,
      workspace: prepared.workspace,
      runnerPrepared: prepared.runnerPrepared,
      originalCwd: opts.originalCwd,
      initialPrompt: opts.initialPrompt,
      initialFiles: opts.initialFiles,
      startupReferences: opts.startupReferences,
      chatLaunchPost: prepared.chatLaunchPost,
      jobRunId: opts.jobRunId,
      sessionIcon: !opts.directory,
    });
  }

  /**
   * The rest of a create from starting the host: what a held launch runs on
   * release. Takes the launch post already written, never writes one again.
   */
  private async continueLaunch(
    id: string,
    opts: {
      /** The row as the create read it; a released launch reads it again. */
      agent?: AgentRecord;
      runnerPrepared?: boolean;
      workspace: { effectiveCwd: string } | null;
      originalCwd: string;
      initialPrompt: string | undefined;
      initialFiles: SeededFile[];
      startupReferences?: StartupReference[];
      chatLaunchPost: ChatLaunchPost | null;
      jobRunId: string | undefined;
      /** A released launch keeps the attempt's ID. */
      launchId?: string;
      /** Warm the icon up through the session: there was no folder to read at create. */
      sessionIcon?: boolean;
    }
  ): Promise<void> {
    const { workspace, chatLaunchPost } = opts;
    // One ID for this attempt, wherever it is held or retried.
    const launchId = opts.launchId ?? randomUUID();
    this.activeCreateLaunches.set(id, launchId);
    let hostReady = false;
    try {
      const agent = opts.agent ?? (await this.getRequiredAgent(id));
      if (await this.holdLaunch(agent, "create", launchId, opts)) return;
      let started: { sessionId: string };
      try {
        started = await this.startHost(agent, {
          resumeSessionId: null,
          jobRunId: opts.jobRunId,
          recordWorkspaceProgress: true,
          runnerPrepared: opts.runnerPrepared,
          launchId,
        });
      } catch (error) {
        // Refused by the runner's update fence: nothing started.
        if (
          await this.holdRefusedLaunch(agent, error, "create", launchId, opts)
        )
          return;
        throw error;
      }
      hostReady = true;
      const { sessionId } = started;
      // A launch that had no folder to read at create warms up now that its
      // launch checkout exists (a released create had none to read).
      if (opts.sessionIcon ?? true)
        await agentIconPath(this.pool, this.checkoutReadRunners(), agent).catch(
          () => null
        );
      const images = chatLaunchPost?.images;
      if (opts.initialFiles.length) {
        const filesDir = resolveFilesDir(
          id,
          agent.filesDir,
          this.config.filesRoot
        );
        // The first turn's own files go with it; the rest are put here.
        const sources = new Set(images?.map((image) => image.path));
        for (const file of opts.initialFiles) {
          const source = path.join(filesDir, file.fileName);
          if (sources.has(source)) continue;
          try {
            await this.whileFenced(agent, () =>
              this.deliverSessionFile(agent, source, file.fileName)
            );
          } catch (error) {
            if (error instanceof LifecycleSuperseded) throw error;
            this.logger.warn(
              { err: error, agentId: id },
              "Startup file is unavailable"
            );
          }
        }
      }
      // The first turn names each reference where the agent opens it: the
      // same path on this machine, so the text is unchanged there.
      const referenced = new Map<string, string>();
      for (const { source, name } of opts.startupReferences ?? []) {
        if (referenced.has(source)) continue;
        try {
          const destination = await this.whileFenced(agent, () =>
            this.deliverSessionFile(agent, source, name, "reference")
          );
          referenced.set(source, destination);
        } catch (error) {
          if (error instanceof LifecycleSuperseded) throw error;
          this.logger.warn(
            { err: error, agentId: id },
            "Startup reference is unavailable"
          );
        }
      }
      await this.pool.query(
        `UPDATE agents SET status = 'running', cli_session_id = $2, setup_phase = NULL, updated_at = NOW() WHERE id = $1`,
        [id, sessionId]
      );
      this.retryLegacyMcpHost(id);
      await this.recordStartup(() =>
        this.launchContextRecorder?.recordStartupDone?.({
          agentId: id,
          cwd: workspace?.effectiveCwd ?? agent.cwd,
        })
      );

      // A prepared checkout already supplied its initial probe.
      if (!workspace) await this.populateGitContext(id);
      this.eventBus.publish(await this.getRequiredAgent(id));
      let initialPrompt = opts.initialPrompt;
      for (const [source, destination] of referenced)
        if (initialPrompt !== undefined && destination !== source)
          initialPrompt = initialPrompt.split(source).join(destination);
      const firstTurn = buildStartupTurn(
        {
          initialPrompt,
          initialFiles: opts.initialFiles,
          chatLaunchPost,
        },
        { jobRunId: opts.jobRunId }
      );
      if (firstTurn)
        await this.sendPromptDetached(
          id,
          firstTurn,
          "first turn",
          images?.length ? { images } : undefined,
          chatLaunchPost
            ? { source: "chat", chatMessageId: chatLaunchPost.messageId }
            : undefined
        );
      this.activeCreateLaunches.delete(id);
      this.ownerReviewAttempts.delete(id);
    } catch (error) {
      if (!(error instanceof LifecycleSuperseded)) {
        if (
          this.activeCreateLaunches.get(id) !== launchId ||
          this.stoppingOrArchiving.has(id)
        )
          throw new LifecycleSuperseded("Agent startup was cancelled.");
        this.activeCreateLaunches.delete(id);
        if (hostReady)
          await this.failCreate(
            id,
            new LaunchHostStarted(errorMessage(error), { cause: error }),
            true
          );
        else await this.failLaunch(id, error);
      }
    }
  }

  /** Put a launch that failed into its terminal state and rethrow. */
  private async failLaunch(id: string, error: unknown): Promise<never> {
    if (error instanceof GitWorktreeError) {
      const lastError = `Worktree creation failed: ${error.message}`;
      await this.recordStartup(() =>
        this.launchContextRecorder?.recordStartupDone?.({
          agentId: id,
          error: lastError,
        })
      );
      await this.setAgentStatus(id, "stopped", lastError);
      await this.setSetupPhase(id, null);
      await this.emitAttention(id, "blocked", lastError);

      throw new AgentError(lastError, error.statusCode);
    }
    return this.failCreate(id, error);
  }

  /**
   * Before a launch or start reaches a held runner: persist it to run on
   * release instead. The agent stays `creating`; nothing was attempted.
   */
  private async holdLaunch(
    agent: AgentRecord,
    kind: "create" | "start",
    launchId: string,
    create?: {
      initialPrompt: string | undefined;
      initialFiles: SeededFile[];
      startupReferences?: StartupReference[];
      chatLaunchPost: ChatLaunchPost | null;
      jobRunId: string | undefined;
    }
  ): Promise<boolean> {
    const runnerId = runnerIdForPlacement(agent.placement);
    if (!runnerId || !this.holds?.isHeld(runnerId)) return false;
    const held = await this.holds.holdLaunch(runnerId, {
      agentId: agent.id,
      kind,
      launchId,
      ...(kind === "create" && create
        ? {
            create: {
              ...(create.initialPrompt !== undefined && {
                initialPrompt: create.initialPrompt,
              }),
              initialFiles: create.initialFiles,
              chatLaunchPost: create.chatLaunchPost,
              ...(create.jobRunId !== undefined && {
                jobRunId: create.jobRunId,
              }),
              ...(create.startupReferences?.length && {
                startupReferences: create.startupReferences,
              }),
            },
          }
        : {}),
    });
    if (held)
      this.logger.info(
        { agentId: agent.id, runnerId, kind },
        "launch held for a runner update"
      );
    return held;
  }

  /** An `update-fenced` refusal under a hold is held again, not failed. */
  private async holdRefusedLaunch(
    agent: AgentRecord,
    error: unknown,
    kind: "create" | "start",
    launchId: string,
    create?: Parameters<AgentManager["holdLaunch"]>[3]
  ): Promise<boolean> {
    return (
      isUpdateFenced(error) &&
      (await this.holdLaunch(agent, kind, launchId, create))
    );
  }

  /**
   * A step the fence refused partway through work that was admitted before
   * it: nothing of the step started, so wait for the hold in place and try
   * the same step again.
   */
  private async whileFenced<T>(
    agent: AgentRecord,
    step: () => Promise<T>,
    kind: "stop" | "other" = "other"
  ): Promise<T> {
    const runnerId = runnerIdForPlacement(agent.placement);
    for (;;) {
      try {
        return await step();
      } catch (error) {
        if (
          !isUpdateFenced(error) ||
          !runnerId ||
          !this.holds?.isHeld(runnerId)
        )
          throw error;
        await this.holds.wait(
          runnerId,
          this.holds.isResuming(runnerId) ? "other" : kind
        );
        await this.assertLifecycleCurrent(agent);
      }
    }
  }

  private async assertLifecycleCurrent(agent: AgentRecord): Promise<void> {
    const current = await this.getAgent(agent.id);
    if (current?.status !== agent.status || current.cwd !== agent.cwd)
      throw new LifecycleSuperseded(
        "The agent changed while its runner was held."
      );
  }

  private workspaceProgress(id: string, type: AgentType): PrepareProgress {
    return async (step) => {
      if ("status" in step && step.status) {
        await this.recordStartup(() =>
          this.launchContextRecorder?.recordStartupStep?.({
            agentId: id,
            label: "Installing dependencies",
            ...step,
          })
        );
      } else {
        await this.setSetupPhase(id, step.phase);
        await this.reportStartupPhase(id, step.phase, type);
      }
    };
  }

  private async storePreparedWorkspace(
    id: string,
    workspace: PreparedWorkspace
  ) {
    const git = workspace.git;
    await this.pool.query(
      `UPDATE agents SET cwd = $2, worktree_path = $3, worktree_branch = $4,
        base_branch = COALESCE($5, base_branch), git_context = $6::jsonb,
        git_context_stale = $7, git_context_updated_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [
        id,
        workspace.effectiveCwd,
        workspace.worktreePath,
        workspace.worktreeBranch,
        workspace.baseBranch,
        git.status === "ok" && git.value ? JSON.stringify(git.value) : null,
        git.status === "error",
      ]
    );
  }

  /** Record setup progress in the stream's workspace block. */
  private async reportStartupPhase(
    id: string,
    phase: SetupPhase,
    type: AgentType
  ): Promise<void> {
    const step =
      phase === "worktree"
        ? { phase, label: "Creating git worktree" }
        : phase === "env"
          ? { phase, label: "Copying local config" }
          : phase === "deps"
            ? { phase, label: "Installing dependencies" }
            : phase === "session"
              ? { phase, label: `Starting ${ENGINE_LABELS[type]}` }
              : null;
    if (!step) return;

    // A recorder that is absent or fails must never take the
    // launch down with it.
    await this.recordStartup(() =>
      this.launchContextRecorder?.recordStartupStep?.({
        agentId: id,
        ...step,
      })
    );
  }

  /** Stream bookkeeping for a launch: best effort, never fatal. */
  private async recordStartup(
    write: () => Promise<unknown> | undefined
  ): Promise<void> {
    try {
      await write();
    } catch (error) {
      this.logger.warn(
        { err: error },
        "could not record the workspace step in the stream"
      );
    }
  }

  private runnerWorkspaceProgress(agent: AgentRecord, usesCheckout: boolean) {
    let progressWrites = Promise.resolve();
    const onEvent = (step: LaunchProgress) => {
      const write = this.workspaceProgress(agent.id, agent.type);
      progressWrites = progressWrites
        .then(async () => {
          if (step.phase === "workspace") {
            if (usesCheckout) await write({ phase: "worktree" });
          } else if (step.phase === "copy") {
            await write({ phase: "env" });
          } else if (step.phase === "ready") {
            await write({ phase: "session" });
          } else if ("status" in step) {
            await write({
              phase: "deps",
              status: step.status,
              ...(step.detail
                ? { detail: step.detail }
                : step.status === "failed"
                  ? {
                      detail:
                        "The runner could not install dependencies. Launch is continuing.",
                    }
                  : {}),
            });
          } else {
            await write({ phase: "deps" });
          }
        })
        .catch((err) =>
          this.logger.warn(
            { err, agentId: agent.id },
            "Could not record runner preparation"
          )
        );
    };
    return { onEvent, settled: () => progressWrites };
  }

  private async prepareRunnerWorkspace(
    agent: AgentRecord,
    preparation: WorkspacePreparation,
    resume: boolean,
    onEvent?: (step: LaunchProgress) => void
  ) {
    const { directory, placement } = checkoutRunners(
      this.checkoutReadRunners(),
      { ...agent, repositorySource: "repository" in preparation.source }
    );
    const runner = directory.for(placement);
    const session = sessionFromWire(agent.id);
    const existing = resume
      ? applied(await runner.call("workspace.resume", { session }))
      : null;
    const prepared =
      existing ??
      applied(
        await runner.call(
          "workspace.prepare",
          { ...preparation, session },
          { onEvent }
        )
      );
    const cwd = displayPath(prepared.path);
    const worktree = prepared.worktree;
    const recorded = await this.pool.query(
      `UPDATE agents SET cwd = $2, launch_cwd = COALESCE(NULLIF(launch_cwd, ''), $2), worktree_branch = $3, base_branch = COALESCE(base_branch, $4),
       worktree_path = $5, updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
      [
        agent.id,
        cwd,
        worktree?.branch ?? null,
        worktree?.base ?? null,
        worktree ? displayPath(worktree.path) : null,
      ]
    );
    if (recorded.rowCount === 0) {
      // Archive may have won while preparation was in flight. Release through
      // the same receipt-aware runner operation; recovery retries a lost reply.
      await runner.call("workspace.release", {
        session,
        deleteBranch: Boolean(worktree && worktree.branch !== worktree.base),
        originalBranch: worktree?.branch ?? null,
      });
      throw new LifecycleSuperseded(
        "The agent was archived during workspace preparation."
      );
    }
    agent.cwd = cwd;
    agent.launchCwd ||= cwd;
    if (worktree) {
      agent.worktreeBranch = worktree.branch;
      agent.worktreePath = displayPath(worktree.path);
      agent.baseBranch ??= worktree.base;
    }
  }

  /**
   * Start (or resume) the agent's host. Builds everything the engine needs
   * (system prompt, MCP credentials, environment) from the agent record and
   * the settings, and hands it to the runtime.
   */
  private async startHost(
    agent: AgentRecord,
    opts: {
      resumeSessionId: string | null;
      jobRunId: string | undefined;
      previousJobFinished?: boolean;
      recordWorkspaceProgress?: boolean;
      runnerPrepared?: boolean;
      /** This attempt's durable ID; only a runner launch carries it. */
      launchId?: string;
      recycle?: RecycleRestart;
    }
  ): Promise<{ sessionId: string; resumed: boolean }> {
    if (!isAcpEngine(agent.type)) {
      throw new AgentError(
        `Agent type "${agent.type}" is not supported by the ACP runtime.`,
        400
      );
    }
    const personality =
      agent.role === "review" || opts.jobRunId
        ? null
        : await getActivePersonality(this.pool);
    const systemPrompt = buildSystemPrompt({
      agent,
      personalityPrompt: personality?.prompt ?? null,
      suggestSessionRename: shouldSuggestSessionRename(agent.name, agent.id, {
        role: agent.role,
        jobRunId: opts.jobRunId,
      }),
      jobRunId: opts.jobRunId ?? null,
      previousJobFinished: opts.previousJobFinished,
    });
    // What the agent was told, at the head of its stream. Best effort in
    // full: a launch must not fail because this record could not be
    // written, whether the write rejects or the recorder cannot do it at
    // all. try/catch, not .catch(), so a synchronous throw is caught too.
    try {
      await this.launchContextRecorder?.recordSystemPrompt?.({
        agentId: agent.id,
        prompt: systemPrompt,
      });
    } catch (error) {
      this.logger.warn(
        { err: error, agentId: agent.id },
        "could not record the agent's system prompt"
      );
    }
    const placement = runnerIdForPlacement(agent.placement) ?? undefined;
    this.streamRecorder.setCwd(agent.id, agentStreamDirectory(agent));
    // Rows a previous host left open (a crash mid-turn) settle first, so the
    // feed never shows a turn that can no longer finish.
    await this.streamRecorder.reconcile(agent.id);
    const mcpUrl = this.directory.mcpUrl(
      agent.placement,
      agent.id,
      opts.jobRunId
    );
    const recordedBinding = (
      await this.pool.query<{ runner_preparation: RecordedPreparation | null }>(
        "SELECT runner_preparation FROM agents WHERE id = $1",
        [agent.id]
      )
    ).rows[0];
    const binding =
      recordedBinding?.runner_preparation &&
      ("repository" in recordedBinding.runner_preparation.source ||
        "session" in recordedBinding.runner_preparation.source)
        ? recordedBinding
        : undefined;
    const steps = this.runnerWorkspaceProgress(
      agent,
      Boolean(binding?.runner_preparation)
    );
    const onWorkspaceProgress = opts.recordWorkspaceProgress
      ? steps.onEvent
      : undefined;
    try {
      if (opts.recycle && !opts.recycle.mayStart())
        throw new RecycleSuperseded();
      if (binding?.runner_preparation) {
        const { pending, ...preparation } = binding.runner_preparation;
        if (!opts.runnerPrepared) {
          await this.prepareRunnerWorkspace(
            agent,
            preparation,
            !opts.recordWorkspaceProgress,
            onWorkspaceProgress
          );
          await steps.settled();
        }
        // Until this point a reboot can prove that no host launch was sent,
        // even if the prepared runner is offline when Dispatch comes back.
        if (pending) {
          const claimed = await this.pool.query(
            "UPDATE agents SET runner_preparation = runner_preparation - 'pending' WHERE id = $1 AND status = 'creating' AND deleted_at IS NULL",
            [agent.id]
          );
          if (!claimed.rowCount)
            throw new LifecycleSuperseded(
              "The agent changed during workspace preparation."
            );
        }
      }
      // A session created under an older files root keeps its recorded
      // folder, on a runner that takes the controller's folder paths; every
      // other session uses its runner's own folder.
      const recordedFilesDir =
        agent.filesDir == null
          ? null
          : resolveFilesDir(agent.id, agent.filesDir, this.config.filesRoot);
      const legacyFilesDir =
        recordedFilesDir !== null &&
        recordedFilesDir !==
          resolveFilesDir(agent.id, null, this.config.filesRoot) &&
        this.directory.for(agent.placement).describe().capabilities.sources
          ?.directory === true
          ? recordedFilesDir
          : null;
      if (legacyFilesDir) await ensureDeliveryDirectory(legacyFilesDir);
      const launch = () =>
        this.runtime.launch({
          agentId: agent.id,
          cwd: agent.cwd,
          placement,
          engine: agent.type,
          fullAccess: agent.type === "opencode" || agent.fullAccess,
          model:
            (agent.type === "antigravity"
              ? agent.requestedModel
              : agent.model) ?? null,
          effort:
            (agent.type === "antigravity"
              ? agent.requestedEffort
              : agent.effort) ?? null,
          speed: agent.speed ?? null,
          systemPrompt,
          firstText: extractPersonaContext(agent.agentArgs ?? []),
          mcp: mcpUrl
            ? {
                name: "dispatch",
                ...mcpUrl,
                token: opts.jobRunId
                  ? createJobMcpToken(
                      this.config.authToken,
                      opts.jobRunId,
                      agent.id
                    )
                  : createAgentMcpToken(this.config.authToken, agent.id),
              }
            : undefined,
          ...(legacyFilesDir && {
            env: { DISPATCH_FILES_DIR: legacyFilesDir },
          }),
          resumeSessionId: opts.resumeSessionId,
          ...(opts.launchId && {
            launchId: opts.launchId,
            beforeLaunchReconcile: () => this.assertLifecycleCurrent(agent),
            ...((opts.recycle?.drain || opts.recycle?.requireResume) && {
              requireResume: true,
            }),
          }),
        });
      // A runner update's resumes bypass the gate: a launch holding a slot
      // can be waiting on that same update's hold, which ends only once the
      // resumes are done.
      if (opts.recycle?.drain) return await launch();
      let waited = false;
      return await this.launchGate.run(
        { runner: placement, engine: agent.type, agentId: agent.id },
        async () => {
          if (opts.recycle && !opts.recycle.mayStart())
            throw new RecycleSuperseded();
          // A stop that came before this launch joined the queue did not
          // find it there: a launch that waited checks it is still wanted.
          if (
            waited &&
            (this.stoppingOrArchiving.has(agent.id) ||
              (await this.getAgent(agent.id))?.status !== "creating")
          )
            throw new LifecycleSuperseded("Agent startup was cancelled.");
          return launch();
        },
        (ahead) => {
          waited = true;
          this.logger.info(
            { agentId: agent.id, engine: agent.type, runner: placement, ahead },
            "Launch waiting for an engine start slot"
          );
        }
      );
    } finally {
      await steps.settled();
    }
  }

  /**
   * Put a half-created agent into its terminal failure state and rethrow.
   *
   * Anything on the create path that can reject has to land here: the row is
   * already inserted as `creating`, so an escaping error would strand it in
   * that state with a stale setup phase.
   */
  private async failCreate(
    id: string,
    error: unknown,
    hostReady = false
  ): Promise<never> {
    const stale = await this.staleReportFailure(id, error);
    if (stale)
      this.logger.warn(
        { err: error, agentId: id, failure: stale.failure },
        "Launch failed on a stale runner report"
      );
    const message = stale?.message ?? errorMessage(error);
    let claimed = false;
    if (!this.stoppingOrArchiving.has(id)) {
      claimed = await this.setAgentStatus(
        id,
        "error",
        message,
        undefined,
        "creating"
      );
      if (!claimed && hostReady)
        claimed = await this.setAgentStatus(
          id,
          "error",
          message,
          undefined,
          "running"
        );
    }
    if (!claimed) {
      this.ownerReviewAttempts.delete(id);
      throw new LifecycleSuperseded("Agent startup was cancelled.");
    }
    // A workspace that never came up says so where it was being watched.
    await this.recordStartup(() =>
      this.launchContextRecorder?.recordStartupDone?.({
        agentId: id,
        error: message,
        ...(stale && { failure: stale.failure }),
      })
    );
    await this.setSetupPhase(id, null);
    await this.emitAttention(
      id,
      "blocked",
      `Failed to create agent: ${message}`
    );

    const failure = new AgentError(`Failed to create agent: ${message}`, 500, {
      cause: error,
    });
    const ownerReview = this.ownerReviewAttempts.get(id);
    this.ownerReviewAttempts.delete(id);
    const handler =
      ownerReview && this.ownerReviewFailureHandler
        ? (failedId: string, failure: unknown) =>
            this.ownerReviewFailureHandler!(failedId, failure, ownerReview)
        : undefined;
    if (
      handler &&
      !this.stoppingOrArchiving.has(id) &&
      (await this.getAgent(id))?.status === "error"
    ) {
      void handler(id, failure).catch((err: unknown) => {
        this.logger.warn(
          { err, agentId: id },
          "Detached launch failure reporting failed"
        );
      });
    }
    throw failure;
  }

  async updateSetupPhase(id: string, phase: SetupPhase): Promise<void> {
    await this.setSetupPhase(id, phase);
  }

  async updateReviewAgentType(
    id: string,
    reviewAgentType: AgentType | null
  ): Promise<void> {
    const result = await this.pool.query(
      `UPDATE agents SET review_agent_type = $2, updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL`,
      [id, reviewAgentType]
    );
    if (result.rowCount === 0) {
      throw new AgentError("Agent not found.", 404);
    }
  }

  async startAgent(id: string): Promise<AgentRecord> {
    return this.serializeLifecycle(id, () => this.claimAndStartAgent(id));
  }
  private async claimAndStartAgent(
    id: string,
    recycle?: RecycleRestart
  ): Promise<AgentRecord> {
    const claimed = await this.pool.query(
      `UPDATE agents SET status = 'creating', last_error = NULL, updated_at = NOW()
       WHERE id = $1 AND status NOT IN ('creating', 'stopping', 'archiving') AND deleted_at IS NULL RETURNING id`,
      [id]
    );
    if (claimed.rows.length === 0) return this.getRequiredAgent(id);
    return this.startAgentClaimed(id, undefined, recycle);
  }

  /** A launch folder, resolved by the runner the launch goes to. */
  private async launchDirectory(placement: Placement, cwd: string) {
    return launchDirectory(await this.resolveLaunchPath(placement, cwd));
  }

  /** `path.resolve` on the runner the launch goes to. */
  private resolveLaunchPath(
    placement: Placement,
    cwd: string,
    options: Omit<Req<"path.resolve">, "path"> = {}
  ) {
    return runnerDirectory(this.checkoutReadRunners())
      .for(placement)
      .call("path.resolve", { path: cwd, ...options });
  }

  /** The worktree request a local launch recorded on its row, if any. */
  private async localPreparation(
    id: string
  ): Promise<WorkspacePreparation | null> {
    const { rows } = await this.pool.query<{
      runner_preparation: RecordedPreparation | null;
    }>("SELECT runner_preparation FROM agents WHERE id = $1", [id]);
    const recorded = rows[0]?.runner_preparation;
    if (!recorded) return null;
    const { pending: _pending, ...request } = recorded;
    return request;
  }

  private async startAgentClaimed(
    id: string,
    /** A released start keeps the attempt's ID. */
    heldLaunchId?: string,
    recycle?: RecycleRestart
  ): Promise<AgentRecord> {
    this.activeCreateLaunches.delete(id);
    const launchId = heldLaunchId ?? randomUUID();
    let agent = await this.getRequiredAgent(id);
    if (!(await this.pendingStop(id)) && (await this.runtime.attach(id))) {
      this.streamRecorder.setCwd(id, agentStreamDirectory(agent));
      await this.setAgentStatus(id, "running", null);

      return (await this.getAgent(id)) as AgentRecord;
    }

    if (!recycle?.drain) await this.setAgentStatus(id, "creating", null);
    try {
      // A stopped host must never be adopted as the result of Start.
      await this.retryPendingStop(id);
      if (!agent.worktreePath) {
        // A worktree launch a restart interrupted: the local runner finishes
        // it from its receipt or from the request the row recorded.
        const recorded = await this.localPreparation(id);
        if (recorded && "directory" in recorded.source) {
          const child = this.directory.bind(agent).for(agent.placement);
          const progress = this.workspaceProgress(id, agent.type);
          const workspace = await resumeLocalWorkspace(child, id, progress)
            .then(
              (resumed) =>
                resumed ??
                prepareRecordedWorkspace(child, id, recorded, progress)
            )
            .catch(asWorktreeError);
          if (workspace) {
            await this.storePreparedWorkspace(id, workspace);
            agent = await this.getRequiredAgent(id);
          }
        }
      }
      // A stopped job still needs its run-scoped tools and launch rules when
      // its host is recreated. Reattaching above keeps the existing context.
      if (recycle && !recycle.mayStart()) throw new RecycleSuperseded();
      if (!recycle?.drain && (await this.holdLaunch(agent, "start", launchId)))
        return (await this.getAgent(id)) as AgentRecord;
      const jobRun = await this.pool.query<{ id: string }>(
        "SELECT id FROM job_runs WHERE agent_id = $1 AND status IN ('started', 'running', 'needs_input') ORDER BY started_at DESC LIMIT 1",
        [id]
      );
      let started: { sessionId: string };
      try {
        started = await this.startHost(agent, {
          resumeSessionId: agent.cliSessionId ?? null,
          jobRunId: jobRun.rows[0]?.id,
          previousJobFinished: Boolean(agent.jobRun) && !jobRun.rows.length,
          launchId,
          recycle,
        });
      } catch (error) {
        // Refused by the runner's update fence: nothing started.
        if (
          !recycle?.drain &&
          (await this.holdRefusedLaunch(agent, error, "start", launchId))
        )
          return (await this.getAgent(id)) as AgentRecord;
        throw error;
      }
      const { sessionId } = started;
      await this.pool.query(
        `UPDATE agents SET status = 'running', cli_session_id = $2, last_error = NULL, setup_phase = NULL, runner_resume_attempt_id = $3, updated_at = NOW() WHERE id = $1`,
        [id, sessionId, recycle?.drain ? launchId : null]
      );
      this.retryLegacyMcpHost(id);
      // Re-populate gitContext on every restart so drift from external git
      // activity gets picked up at start time.
      await this.populateGitContext(id);
      this.eventBus.publish(await this.getRequiredAgent(id));
    } catch (error) {
      if (error instanceof LifecycleSuperseded)
        return this.getRequiredAgent(id);
      if (recycle?.drain) throw error;
      if (error instanceof RecycleSuperseded) {
        await this.setAgentStatus(id, "stopped", null);
        return this.getRequiredAgent(id);
      }
      const message = errorMessage(error);
      await this.setAgentStatus(id, "error", message);
      await this.emitAttention(
        id,
        "blocked",
        `Failed to start agent: ${message}`
      );

      throw new AgentError(`Failed to start agent: ${message}`, 500);
    }

    return (await this.getAgent(id)) as AgentRecord;
  }

  /**
   * Bring the agent's host down and up again so its engine picks up a new
   * sign-in. Not a Stop: the repo's stop hook does not run and the agent's
   * scheduled messages stay, since nothing about the agent's work changed.
   * A host that is not running is just started.
   */
  async restartHost(id: string): Promise<AgentRecord> {
    let waited = false;
    for (;;) {
      let heldRunner: string | undefined;
      const result = await this.serializeLifecycle(id, async () => {
        const agent = await this.getRequiredAgent(id);
        if (agent.status === "running") {
          const runner = runnerIdForPlacement(agent.placement);
          if (runner && this.holds?.isHeld(runner)) {
            heldRunner = runner;
            return agent;
          }
        } else if (waited) return agent;
        return this.restartHostLocked(agent);
      });
      if (!heldRunner) return result;
      // A restart can't come back until the hold opens, so unlike a stop it
      // waits, and outside the lock so a stop or archive can still win.
      await this.holds!.wait(heldRunner);
      waited = true;
    }
  }

  private async restartHostLocked(
    agent: AgentRecord,
    recycle?: RecycleRestart
  ): Promise<AgentRecord> {
    const { id } = agent;
    if (agent.status === "running") {
      // A recycled host already accepted shutdown. Keep admitting chat and
      // schedules to the held Dispatch queue while its binding is cleaned up.
      if (!recycle) await this.setAgentStatus(id, "stopping", null);
      try {
        this.streamRecorder.beginStop(id);
        await this.runtime.stop(id, false);
        await this.streamRecorder.settleStopped(id);
        if (!recycle || !recycle.mayStart()) {
          await this.setAgentStatus(id, "stopped", null);
          if (recycle) return this.getRequiredAgent(id);
        }
        this.notifyStreamWrite(id, true);
      } catch (error) {
        const message = errorMessage(error);
        await this.setAgentStatus(id, "error", message);
        throw new AgentError(`Failed to restart agent: ${message}`, 500);
      }
    }
    return this.claimAndStartAgent(id, recycle);
  }

  /** Called once the update coordinator has confirmed this exact target. */
  startRunnerHostRecycling(update: ConfirmedRunnerUpdate): void {
    this.hostRecycler.start(update);
  }

  runnerHostRecycleProgress(
    runnerId: string
  ): RunnerHostRecycleProgress | null {
    return this.hostRecycler.progress(runnerId);
  }

  /** Cancel future leases. A host that accepted shutdown still needs cleanup. */
  stopRunnerHostRecycling(runnerId: string): void {
    this.clearRecycleDeferrals(runnerId);
    this.hostRecycler.stop(runnerId);
  }

  /** Before a new update holds the runner: stop and finish what is in flight. */
  settleRunnerHostRecycling(runnerId: string): Promise<void> {
    this.clearRecycleDeferrals(runnerId);
    return this.hostRecycler.stopAndSettle(runnerId);
  }

  private clearRecycleDeferrals(runnerId: string) {
    for (const key of this.recycleDeferrals.keys())
      if (key.startsWith(`${runnerId}:`)) this.recycleDeferrals.delete(key);
  }

  /**
   * Whether this exact host instance completed an ACP attach over that
   * runner connection. A connected runner alone never satisfies it.
   */
  isRunnerSessionAttached(
    runnerId: string,
    session: { sessionId: string; instanceId: string },
    epoch: number
  ): boolean {
    return (this.runtime.runnerHosts?.(runnerId) ?? []).some(
      (host) =>
        host.agentId === session.sessionId &&
        host.instanceId === session.instanceId &&
        host.attachedEpoch === epoch
    );
  }

  /** Reattach a session a runner retains; only an agent placed on it. */
  async attachRunnerSession(runnerId: string, agentId: string): Promise<void> {
    const agent = await this.getAgent(agentId);
    if (!agent || !isOnRunner(agent.placement, runnerId)) return;
    this.streamRecorder.setCwd(agentId, agentStreamDirectory(agent));
    await this.runtime.attach(agentId);
  }

  setRunnerDrainReceipt(runnerId: string, ids: string[]): void {
    const next = new Set(ids);
    for (const id of this.runnerDrainReceipts.get(runnerId) ?? []) {
      if (next.has(id)) continue;
      this.drainedHostHolds.get(id)?.release();
      this.drainedHostHolds.delete(id);
      this.runtime.releaseRunnerHost?.(id);
    }
    if (ids.length) this.runnerDrainReceipts.set(runnerId, next);
    else this.runnerDrainReceipts.delete(runnerId);
  }

  /** Told of each stop, archive or delete of an agent with a resume receipt. */
  onRunnerResumeEnded(listener: (id: string) => Promise<void>): () => void {
    this.endRunnerResume = listener;
    return () => {
      if (this.endRunnerResume === listener) this.endRunnerResume = undefined;
    };
  }

  private hasRunnerDrainReceipt(id: string): boolean {
    return [...this.runnerDrainReceipts.values()].some((ids) => ids.has(id));
  }

  /** Resume entries a stop, archive or delete has ended. */
  async endedRunnerResumes(ids: string[]): Promise<string[]> {
    const running = new Set(
      (await this.updateResumeSnapshot(ids)).map(({ id }) => id)
    );
    return ids.filter(
      (id) => !running.has(id) || this.stoppingOrArchiving.has(id)
    );
  }

  /**
   * The runner's live inventory, with attachment state from its channels.
   * On older runners, legacy identities can be
   * absent from its retained list. A waiting drain passes its connection and
   * what the runner last answered: a host attached on that connection needs
   * no question, and any other is asked only when it has no answer yet.
   */
  async runnerDrainHosts(
    runnerId: string,
    retainedIds: string[],
    waiting?: { epoch: number; answers: Map<string, boolean> }
  ) {
    this.runtime.wakeRunnerDrain?.(runnerId);
    const hosts = new Map(
      (this.runtime.runnerHosts?.(runnerId) ?? []).map((host) => [
        host.agentId,
        host,
      ])
    );
    const sessionList = await this.runtime.listRunnerSessions?.(runnerId);
    if (sessionList) {
      return sessionList.sessions
        .filter((session) => session.state === "live")
        .map((session) => {
          const id = sessionToWire(session.session);
          const attached = hosts.get(id);
          const host =
            session.instanceId === attached?.instanceId ? attached : undefined;
          if (waiting) {
            if (host?.attachedEpoch === waiting.epoch)
              waiting.answers.delete(id);
            else waiting.answers.set(id, true);
          }
          return { id, host };
        });
    }
    const selectedRunner = runnerId;
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT id FROM agents
        WHERE status IN ('running', 'creating', 'stopping', 'archiving')
          AND runner_id = $1 AND deleted_at IS NULL`,
      [selectedRunner ?? null]
    );
    const ids = new Set([
      ...retainedIds,
      ...hosts.keys(),
      ...rows
        .filter(({ id }) => !this.holds?.hasLaunch(id))
        .map(({ id }) => id),
    ]);
    const inventory = await Promise.all(
      [...ids].map(async (id) => {
        const host = hosts.get(id);
        if (waiting && host?.attachedEpoch === waiting.epoch) {
          waiting.answers.delete(id);
          return { id, host };
        }
        const answer = waiting?.answers.get(id);
        if (answer !== undefined) return answer ? { id, host } : null;
        try {
          const alive =
            (await this.runtime.runnerHostAlive?.(runnerId, id)) !== false;
          waiting?.answers.set(id, alive);
          return alive ? { id, host } : null;
        } catch {
          waiting?.answers.set(id, true);
          return { id, host: undefined };
        }
      })
    );
    return inventory.filter((entry) => entry !== null);
  }

  /** Persist the running-row receipt before asking an idle host to exit. */
  async stopRunnerHostForDrain(
    runnerId: string,
    host: RunnerHostIdentity,
    epoch: number,
    mayStop: () => boolean,
    record: (entry: RunnerResumeAgent) => Promise<void>
  ): Promise<void> {
    const id = host.agentId;
    if (this.lifecycleOperations.has(id) || this.drainedHostHolds.has(id))
      return;
    await this.serializeLifecycle(id, async () => {
      const agent = await this.getAgent(id);
      if (
        agent?.status !== "running" ||
        !agent.cliSessionId ||
        !isOnRunner(agent.placement, runnerId) ||
        this.stoppingOrArchiving.has(id)
      )
        return;
      const hold = this.runtime.holdForRecycle?.(runnerId, host, epoch);
      if (!hold) return;
      let keep = false;
      try {
        if (!(await hold.quiesce())) return;
        const [entry] = await this.updateResumeSnapshot([id]);
        if (!entry || this.stoppingOrArchiving.has(id) || !mayStop()) return;
        await record({ ...entry, sessionId: agent.cliSessionId });
        if (this.stoppingOrArchiving.has(id) || !hold.current() || !mayStop())
          return;
        keep = await hold.shutdown();
        if (keep) this.drainedHostHolds.set(id, hold);
      } finally {
        if (!keep) hold.release();
      }
    });
  }

  /**
   * The running session remains the claim across unrelated row edits. An
   * already resumed host is attached in place after a controller restart. False when there is nothing to resume.
   */
  async resumeRunnerDrainHost(
    runnerId: string,
    attemptId: string,
    entry: RunnerResumeAgent,
    /** Records that the launch is about to happen. */
    beforeLaunch?: () => Promise<void>
  ): Promise<boolean> {
    const id = entry.id;
    const release = () => {
      this.drainedHostHolds.get(id)?.release();
      this.drainedHostHolds.delete(id);
    };
    const dropped = () => {
      release();
      return false;
    };
    // Stop or restart can be inside the lifecycle lock waiting for the hold.
    if (
      this.stoppingOrArchiving.has(id) ||
      (await this.getAgent(id))?.status !== "running"
    )
      return dropped();
    return this.serializeLifecycle(id, async () => {
      if (!(await this.runnerResumeWanted(runnerId, entry))) return dropped();
      const unchanged =
        entry.sessionId !== undefined ||
        (await this.eligibleUpdateResumes([entry])).has(id);
      if (!unchanged && !entry.launching) return dropped();
      if (await this.runtime.runnerHostAlive?.(runnerId, id)) {
        if (this.drainedHostHolds.has(id))
          throw new Error("The quiesced runner host is still exiting.");
        release();
        this.runtime.reattachRunnerHost?.(id);
        if (!(await this.runtime.attach(id)))
          throw new Error("The runner host has not reattached.");
        const session = this.runtime.runnerHostSession?.(id);
        if (!session)
          throw new Error("The runner host has not reported its session.");
        const claimed =
          entry.sessionId ?? (await this.getRequiredAgent(id)).cliSessionId;
        if (session === claimed) return true;
        // Alive is not resumed: a refused resume's host can outlive its stop.
        try {
          await this.runnerForce.stop(runnerId, id);
        } catch (err) {
          this.logger.warn(
            { err, agentId: id, runnerId },
            "could not stop a host that resumed another session"
          );
        }
        await this.failRunnerResume(id);
        this.runtime.disownRunnerHost?.(id);
        return dropped();
      }
      if (!unchanged || this.stoppingOrArchiving.has(id)) return dropped();
      if (entry.launching && entry.sessionId !== undefined) {
        const { rowCount } = await this.pool.query(
          "SELECT 1 FROM agents WHERE id = $1 AND runner_resume_attempt_id = $2",
          [id, attemptId]
        );
        // A completed launch died before its progress was saved to the file.
        if (rowCount) return dropped();
      }
      await beforeLaunch?.();
      if (!(await this.runnerResumeWanted(runnerId, entry))) return dropped();
      try {
        await this.startAgentClaimed(id, attemptId, {
          drain: true,
          mayStart: () => !this.stoppingOrArchiving.has(id),
        });
      } catch (error) {
        if (!(error instanceof RunnerResumeRefused)) throw error;
        await this.failRunnerResume(id);
        this.runtime.disownRunnerHost?.(id);
        return dropped();
      }
      release();
      return true;
    });
  }

  private async runnerResumeWanted(runnerId: string, entry: RunnerResumeAgent) {
    const agent = await this.getAgent(entry.id);
    return (
      agent?.status === "running" &&
      !this.stoppingOrArchiving.has(entry.id) &&
      isOnRunner(agent.placement, runnerId) &&
      Boolean(agent.cliSessionId) &&
      // A resume never moves the row's ID, so the receipt's stays good. Claude
      // and Codex can open a new session when a resume fails, but this launch
      // passes `requireResume`: the runtime refuses a host that didn't resume
      // the same ID, before `startAgentClaimed` writes the row.
      (entry.sessionId === undefined || agent.cliSessionId === entry.sessionId)
    );
  }

  /**
   * A resume that kept failing ends as a failed start, so it does not keep
   * the runner's other work held. False while a host may still be alive.
   */
  async abandonRunnerResume(
    runnerId: string,
    entry: RunnerResumeAgent
  ): Promise<boolean> {
    const { id } = entry;
    if (!(await this.runnerResumeWanted(runnerId, entry))) return true;
    if ((await this.runtime.runnerHostAlive?.(runnerId, id)) !== false)
      return false;
    if (await this.runnerResumeWanted(runnerId, entry))
      await this.failRunnerResume(id);
    return true;
  }

  private async failRunnerResume(id: string) {
    if (
      await this.setAgentStatus(
        id,
        "error",
        RUNNER_RESUME_FAILED,
        undefined,
        "running"
      )
    )
      await this.emitAttention(id, "blocked", RUNNER_RESUME_FAILED);
  }

  /** Crossing the old web MCP launch record never interrupts a running turn.
   * The runtime holds new input before announcing an idle legacy host. */
  private readonly deferredLegacyMcp = new Set<string>();

  private retryLegacyMcpHost(id: string): void {
    if (
      !this.deferredLegacyMcp.has(id) ||
      this.recyclingHosts.has(id) ||
      this.stoppingOrArchiving.has(id) ||
      this.lifecycleOperations.has(id)
    )
      return;
    this.deferredLegacyMcp.delete(id);
    void this.recycleLegacyMcpHost(id).catch((error) =>
      this.logger.error({ error, agentId: id }, "Legacy tools retry failed")
    );
  }

  private async recycleLegacyMcpHost(id: string): Promise<void> {
    if (
      this.recyclingHosts.has(id) ||
      this.stoppingOrArchiving.has(id) ||
      this.lifecycleOperations.has(id)
    ) {
      this.deferredLegacyMcp.add(id);
      return;
    }
    this.deferredLegacyMcp.delete(id);
    const agent = await this.getAgent(id);
    if (!agent || agent.status !== "running") {
      if (agent?.status === "creating" || agent?.status === "stopping")
        this.deferredLegacyMcp.add(id);
      return;
    }
    // A lifecycle operation can begin while the row lookup is in flight.
    if (
      this.recyclingHosts.has(id) ||
      this.stoppingOrArchiving.has(id) ||
      this.lifecycleOperations.has(id)
    ) {
      this.deferredLegacyMcp.add(id);
      return;
    }
    const runnerId = runnerIdForPlacement(agent.placement);
    const host = this.runtime
      .runnerHosts?.(runnerId)
      .find((host) => host.agentId === id && host.legacyControllerMcp);
    if (!host || this.recyclingHosts.has(id)) return;
    this.recyclingHosts.add(id);
    const eligible = () => !this.stoppingOrArchiving.has(id);
    let refusal = "host_hold_unavailable";
    const hold = this.runtime.holdForRecycle?.(
      runnerId,
      host,
      undefined,
      (reason) => {
        refusal = reason;
      }
    );
    try {
      if (!hold) {
        if (
          [
            "delivery_in_progress",
            "interrupt_in_progress",
            "runner_update_hold",
            "host_already_held",
          ].includes(refusal)
        )
          return;
        throw new Error("The legacy host could not be held for migration.");
      }
      if (!(await hold.quiesce())) {
        if ((await this.runtime.runnerTurn?.(id))?.open) return;
        throw new Error("The legacy host did not reach a safe idle boundary.");
      }
      await this.serializeLifecycle(id, async () => {
        const current = await this.getAgent(id);
        if (!eligible() || current?.status !== "running") return;
        if (!hold.current())
          throw new Error("The legacy host migration lease was lost.");
        if (!current.cliSessionId)
          throw new Error("The saved agent session is missing.");
        if (!(await hold.shutdown()))
          throw new Error("The legacy host could not be shut down safely.");
        const resumed = await this.restartHostLocked(current, {
          mayStart: eligible,
          requireResume: true,
        });
        if (
          resumed.status !== "running" ||
          resumed.cliSessionId !== current.cliSessionId
        )
          throw new Error("The saved agent session could not be resumed.");
      });
    } catch (error) {
      this.logger.error(
        { error, agentId: id },
        "Legacy agent tools migration failed"
      );
      if (eligible())
        await this.setAgentStatus(
          id,
          "error",
          "Dispatch could not restore this agent's tools. Start it to resume the saved session."
        );
    } finally {
      hold?.release();
      this.recyclingHosts.delete(id);
      this.retryLegacyMcpHost(id);
    }
  }

  private async recycleRunnerHost(
    update: ConfirmedRunnerUpdate,
    host: RunnerHostIdentity,
    active: () => boolean
  ): Promise<boolean> {
    const id = host.agentId;
    const key = `${update.runnerId}:${id}`;
    const defer = (reason: string) => {
      const state = `${update.attemptId}:${host.instanceId}:${reason}`;
      if (this.recycleDeferrals.get(key) !== state) {
        this.recycleDeferrals.set(key, state);
        this.logger.info(
          {
            runnerId: update.runnerId,
            agentId: id,
            attemptId: update.attemptId,
            hostInstanceId: host.instanceId,
            hostBuild: host.build,
            reason,
          },
          "Runner host recycle deferred"
        );
      }
      return false;
    };
    const eligible = () => !this.stoppingOrArchiving.has(id);
    const targetOnline = () => {
      const advert = this.directory.selfUpdate(update.runnerId)?.advert;
      return (
        advert?.revision === update.revision &&
        advert.installedSha256 === update.sha256
      );
    };
    if (!eligible()) return defer("lifecycle_ended");
    if (this.lifecycleOperations.has(id)) return defer("lifecycle_in_progress");
    if (!targetOnline()) return defer("runner_build_changed");
    let refusal = "host_hold_unavailable";
    const hold = this.runtime.holdForRecycle?.(
      update.runnerId,
      host,
      undefined,
      (reason) => {
        refusal = reason;
      }
    );
    if (!hold) return defer(refusal);
    this.recyclingHosts.add(id);
    try {
      if (!(await hold.quiesce())) return defer("host_not_quiescent");
      if (!eligible()) return defer("lifecycle_ended");
      if (!active()) return defer("recycle_pass_superseded");
      return await this.serializeLifecycle(id, async () => {
        const agent = await this.getAgent(id);
        if (agent?.status !== "running") return defer("agent_not_running");
        if (!agent.cliSessionId) return defer("missing_cli_session");
        if (!isOnRunner(agent.placement, update.runnerId))
          return defer("placement_changed");
        const location = runnerIdForPlacement(agent.placement);
        if (this.directory.for(agent.placement).connection.state !== "ready")
          return defer("runner_unavailable");

        // There is no engine-side wait token for Dispatch children. A live
        // child (including a reviewer) can still owe this session a reply.
        const children = await this.pool.query(
          `SELECT 1 FROM agents
           WHERE (parent_agent_id = $1 OR (role = 'review' AND launched_by_agent_id = $1))
             AND deleted_at IS NULL AND status IN ('creating', 'running', 'stopping')
           LIMIT 1`,
          [id]
        );
        if (children.rows.length) return defer("live_dependents");
        if (!eligible()) return defer("lifecycle_ended");
        if (!active()) return defer("recycle_pass_superseded");
        if (!targetOnline()) return defer("runner_build_changed");
        if (this.holds?.isHeld(update.runnerId))
          return defer("runner_update_hold");
        if (!hold.current()) return defer("quiesce_lease_lost");
        if (!(await hold.shutdown())) return defer("shutdown_refused");

        const restarted = await this.restartHostLocked(agent, {
          mayStart: () => eligible() && targetOnline(),
        });
        const confirmed =
          restarted.status === "running" &&
          restarted.cliSessionId === agent.cliSessionId &&
          this.runtime
            .runnerHosts?.(update.runnerId)
            .some(
              (replacement) =>
                replacement.agentId === id &&
                replacement.instanceId !== host.instanceId &&
                replacement.build?.revision === update.revision
            ) === true;
        if (!confirmed) return defer("replacement_not_confirmed");
        this.recycleDeferrals.delete(key);
        return true;
      });
    } finally {
      this.recyclingHosts.delete(id);
      hold.release();
      this.retryLegacyMcpHost(id);
    }
  }

  private readonly stopContext = new AsyncLocalStorage<string>();

  private readonly activeStops = new Map<string, Promise<AgentRecord>>();

  async stopAgent(
    id: string,
    input: StopAgentInput = {}
  ): Promise<AgentRecord> {
    const stop = this.terminateLifecycle(id, () =>
      this.stopContext.run(id, () => this.stopAgentSerialized(id, input))
    );
    this.activeStops.set(id, stop);
    try {
      return await stop;
    } finally {
      if (this.activeStops.get(id) === stop) this.activeStops.delete(id);
    }
  }

  private async stopAgentSerialized(
    id: string,
    input: StopAgentInput
  ): Promise<AgentRecord> {
    let agent = await this.getRequiredAgent(id);
    const location = runnerIdForPlacement(agent.placement);
    const runnerId = runnerIdForPlacement(agent.placement);
    const guard = runnerId && this.holds ? agent.status : undefined;
    await this.cancelSchedules?.(id).catch((err) =>
      this.logger.warn(
        { err, agentId: id },
        "could not cancel scheduled messages"
      )
    );
    const force = input.force ?? false;
    if (agent.status === "archiving") return agent;

    // A launch still held for a runner update never reached the runner:
    // cancelling it is the whole stop.
    if (await this.holds?.takeLaunch(id)) {
      if (await this.setAgentStatus(id, "stopped", null, undefined, guard))
        await this.setSetupPhase(id, null);
      await this.releaseSecrets(id);
      return this.getRequiredAgent(id);
    }

    if (agent.status === "stopped") {
      // Recovery may have lost the attachment while a runner still owns host
      // state. Explicit force Stop reconciles that state under its own checks.
      if (force) await this.runtime.stop(id, true);
      await this.releaseSecrets(id);
      // A user Stop cancels pending update resume even while already stopped.
      await this.pool.query(
        "UPDATE agents SET last_error = NULL, updated_at = NOW() WHERE id = $1 AND status = 'stopped'",
        [id]
      );
      return this.getRequiredAgent(id);
    }

    const hasResume = runnerId && this.hasRunnerDrainReceipt(id);
    if (
      hasResume &&
      (await this.runtime.runnerHostAlive?.(runnerId, id).catch(() => true)) ===
        false
    ) {
      await this.setAgentStatus(id, "stopped", null, undefined, guard);
      await this.releaseSecrets(id);
      return this.getRequiredAgent(id);
    }

    // The stop hook and the stop run on the runner; its update fence would
    // refuse both. Wait for it first, with the agent untouched. A drain that
    // is waiting or resuming lets both through.
    if (
      runnerId &&
      this.holds &&
      this.directory.for(agent.placement).connection.state === "ready"
    ) {
      await this.holds.wait(runnerId, "stop");
      agent = await this.getRequiredAgent(id);
      if (agent.status === "archiving" || agent.status === "stopped")
        return agent;
    }

    if (
      !(await this.setAgentStatus(
        id,
        "stopping",
        null,
        undefined,
        agent.status
      ))
    )
      return this.getRequiredAgent(id);

    // After the stopping claim, refuse secret submissions racing cleanup.
    await this.releaseSecrets(id);
    try {
      await runLifecycleHook(
        "stop",
        agent,
        this.logger,
        this.checkoutReadRunners(),
        (request) =>
          this.whileFenced({ ...agent, status: "stopping" }, request, "stop")
      );
    } catch (err) {
      if (err instanceof LifecycleSuperseded) return this.getRequiredAgent(id);
      this.logger.warn(
        { err, agentId: id },
        "Stop hook failed; continuing shutdown"
      );
    }

    if ((await this.getRequiredAgent(id)).status !== "stopping")
      return this.getRequiredAgent(id);

    try {
      const result = await this.pool.query<{ launch_id: string | null }>(
        `INSERT INTO pending_agent_stops (agent_id, runner_id, launch_id, force)
         SELECT id, $2::text, host_launch_id, $3 FROM agents WHERE id = $1
         ON CONFLICT (agent_id) DO UPDATE SET
           runner_id = EXCLUDED.runner_id, launch_id = EXCLUDED.launch_id,
           force = EXCLUDED.force RETURNING launch_id`,
        [id, runnerIdForPlacement(agent.placement), force]
      );
      const launchId = result.rows[0]?.launch_id;
      this.streamRecorder.beginStop(id);
      let deferred = false;
      try {
        if (launchId) await this.runtime.stop(id, force, launchId);
        else await this.runtime.stop(id, force);
      } catch (error) {
        if (!isStopDeferred(error)) {
          await this.clearPendingStop(id);
          throw error;
        }
        deferred = true;
      }
      await this.streamRecorder.settleStopped(id);
      await this.setAgentStatus(id, "stopped", null, undefined, "stopping");

      if (!deferred) await this.clearPendingStop(id);

      this.notifyStreamWrite(id, true);
    } catch (error) {
      const message = errorMessage(error);
      if (
        !(await this.setAgentStatus(
          id,
          "error",
          message,
          undefined,
          "stopping"
        ))
      )
        return this.getRequiredAgent(id);
      await this.emitAttention(
        id,
        "blocked",
        `Failed to stop agent: ${message}`
      );

      throw new AgentError(`Failed to stop agent: ${message}`, 500);
    }

    return (await this.getAgent(id)) as AgentRecord;
  }

  private async pendingStop(id: string): Promise<PendingAgentStop | undefined> {
    return (
      await this.pool.query<PendingAgentStop>(
        "SELECT agent_id, runner_id, launch_id, force FROM pending_agent_stops WHERE agent_id = $1",
        [id]
      )
    ).rows[0];
  }

  private async clearPendingStop(id: string): Promise<void> {
    await this.pool.query(
      "DELETE FROM pending_agent_stops WHERE agent_id = $1",
      [id]
    );
  }

  /** Called under the same lifecycle lock as Start and Stop. */
  private async retryPendingStop(id: string): Promise<void> {
    const intent = await this.pendingStop(id);
    if (!intent || !this.runtime.retryStop) return;

    // If Dispatch restarted mid-Stop, finish the user-facing transition even
    // if the runner is still unavailable. An already newer launch owns its
    // own status and stream.
    const agent = await this.getAgent(id);
    if (agent?.status === "stopping") {
      this.streamRecorder.beginStop(id);
      await this.streamRecorder.settleStopped(id);
      await this.setAgentStatus(id, "stopped", null, undefined, "stopping");
      this.notifyStreamWrite(id, true);
    }
    if (!intent.launch_id) {
      // Legacy hosts have no persisted launch identity. Start drains their
      // stop first; if the row has moved on, an unscoped retry is unsafe.
      const current = await this.pool.query<{ host_launch_id: string | null }>(
        "SELECT host_launch_id FROM agents WHERE id = $1",
        [id]
      );
      if (current.rows[0]?.host_launch_id || agent?.status === "running") {
        await this.clearPendingStop(id);
        return;
      }
    }
    await this.runtime.retryStop(
      id,
      intent.force,
      intent.runner_id,
      intent.launch_id ?? undefined
    );
    await this.clearPendingStop(id);
  }

  private retryingStops = false;

  private async retryPendingStops(): Promise<void> {
    if (this.retryingStops || !this.runtime.retryStop) return;
    this.retryingStops = true;
    try {
      const { rows } = await this.pool.query<{ agent_id: string }>(
        "SELECT agent_id FROM pending_agent_stops"
      );
      await Promise.all(
        rows.map(async ({ agent_id: id }) => {
          // A reconcile observation may briefly own this lock. Keep durable
          // Stop intent queued behind it instead of dropping this replay pass.
          await this.serializeLifecycle(id, () =>
            this.retryPendingStop(id)
          ).catch((err) => {
            if (!isStopDeferred(err))
              this.logger.warn(
                { err, agentId: id },
                "Could not retry agent stop"
              );
          });
        })
      );
    } finally {
      this.retryingStops = false;
    }
  }

  retryStopsOnReconnect(): void {
    void this.retryPendingStops().catch((err) =>
      this.logger.warn({ err }, "Could not load pending agent stops")
    );
  }

  startArchiveCleanup(): void {
    void this.archiveCleanup
      .start()
      .catch((err) =>
        this.logger.warn({ err }, "Could not start archive cleanup retries")
      );
  }

  stopArchiveCleanup(): void {
    this.archiveCleanup.stop();
  }

  retryArchiveCleanupsOnReconnect(runnerId?: string): Promise<void> {
    return this.archiveCleanup
      .onRunnerReady(runnerId)
      .catch((err) =>
        this.logger.warn(
          { err, runnerId },
          "Could not retry archive cleanups on runner reconnect"
        )
      );
  }

  isArchiveCleanupRunning(agentId: string): boolean {
    return this.archiveCleanup.isRunning(agentId);
  }

  async retryArchiveCleanup(agentId: string): Promise<HistoryArchiveCleanup> {
    return this.archiveCleanup.retryNow(agentId);
  }

  async discardArchiveCleanup(agentId: string): Promise<void> {
    return this.archiveCleanup.discard(agentId);
  }

  async drainArchiveCleanups(): Promise<void> {
    return this.archiveCleanup.drain();
  }

  async beginArchive(
    id: string,
    cleanupWorktree: WorktreeCleanupMode = "auto"
  ): Promise<AgentRecord> {
    const stop = this.activeStops.get(id);
    const reentrantStop = this.stopContext.getStore() === id;
    if (stop && !reentrantStop) await waitForArchiveStop(stop);
    return this.terminateLifecycle(
      id,
      async () => {
        await this.cancelSchedules?.(id).catch((err) =>
          this.logger.warn(
            { err, agentId: id },
            "could not cancel scheduled messages"
          )
        );
        // Archive wins over a launch held for a runner update.
        await this.holds?.takeLaunch(id);
        const archived = await beginArchiveImpl(
          this.archiveDeps(),
          id,
          cleanupWorktree
        );
        await this.releaseSecrets(id);
        return archived;
      },
      !reentrantStop &&
        !stop &&
        (this.recyclingHosts.has(id) || this.hasRunnerDrainReceipt(id))
    );
  }

  async executeArchive(
    id: string,
    callbacks: {
      onPhaseChange: (agent: AgentRecord) => void;
      onComplete: (deletedIds: string[]) => void;
      onError: (error: unknown) => void;
    }
  ): Promise<void> {
    return executeArchiveImpl(this.archiveDeps(), id, callbacks);
  }

  async checkArchivePreview(id: string): Promise<AgentArchivePreview> {
    return previewArchive(this.archiveDeps(), id, (agent) =>
      this.worktreeStatus(agent)
    );
  }

  async checkWorktreeStatus(id: string): Promise<WorktreeStatus> {
    return this.worktreeStatus(await this.getRequiredAgent(id));
  }

  private async worktreeStatus(agent: AgentRecord): Promise<WorktreeStatus> {
    let observation;
    try {
      observation = await observeArchiveCheckout(
        this.pool,
        agent,
        this.directory
      );
    } catch {
      throw new CheckoutStatusUnavailable();
    }
    const { checkout, ownership, borrowers } = observation;
    if (ownership === "owned" && !checkout) {
      // The runner answered that its checkout is gone. Return the answer for the row's
      // recorded worktree, or its no-worktree answer when none is recorded.
      const worktreePath = agent.worktreePath ?? null;
      return {
        ownership,
        borrowers,
        hasWorktree: worktreePath !== null,
        hasUnmergedCommits: false,
        hasUncommittedChanges: false,
        worktreePath,
        branchName: null,
        changedFiles: [],
        uncommittedFiles: [],
      };
    }
    return {
      ownership,
      borrowers,
      checkoutState: checkout?.stateId,
      hasWorktree: checkout !== null,
      hasUnmergedCommits: checkout?.unmerged ?? false,
      hasUncommittedChanges: Boolean(checkout?.uncommittedFiles.length),
      worktreePath: checkout?.path ?? null,
      branchName: checkout?.branch ?? null,
      changedFiles: checkout?.changedFiles ?? [],
      uncommittedFiles: checkout?.uncommittedFiles ?? [],
    };
  }

  /** Run the existing recorder before DB startup as well as on reconcile ticks. */
  async maintainServerLogs(): Promise<void> {
    await this.diagnostics.maybeMaintenanceLogs();
  }

  async reconcileAgents(): Promise<void> {
    this.retryStopsOnReconnect();
    // Two passes: status reconciliation + orphan-session cleanup. The
    // SSE broadcaster doesn't need the changed-record list at this
    // entry point, so we drop the return value.
    await this.reconciler.reconcileAgentStatuses();
    await this.reconciler.cleanupOrphanedHosts();
  }

  /**
   * Periodic reconciliation returns the changed records for broadcast.
   * Enrolled runners can connect after startup, so also retry their sweep.
   */
  async reconcileAgentStatuses(): Promise<AgentRecord[]> {
    this.retryStopsOnReconnect();
    const changed = await this.reconciler.reconcileAgentStatuses();
    const ready = await this.directory.readyRunnerIds();
    if (ready.length) await this.reconciler.cleanupOrphanedHosts(ready);
    void this.retryRunnerCleanup().catch((err) =>
      this.logger.warn({ err }, "Could not retry runner cleanup")
    );
    return changed;
  }

  private readonly retiredDeliverySessions = new Set<string>();

  /** Unreachable runners retain their evidence; cleanup failures cannot block other sessions. */
  private async retireRevokedDeliveryState(): Promise<void> {
    const revoked = (await this.directory.managementList(true))
      .filter((row) => row.status === "revoked")
      .map((row) => row.id);
    if (!revoked.length) return;
    const { rows } = await this.pool.query<{ id: string }>(
      "SELECT id FROM agents WHERE runner_id = ANY($1::text[])",
      [revoked]
    );
    for (const { id } of rows) {
      if (this.retiredDeliverySessions.has(id)) continue;
      try {
        await this.runtime.clearDeliveryState?.(id);
        this.retiredDeliverySessions.add(id);
      } catch (err) {
        this.logger.debug(
          { err, agentId: id },
          "Runner delivery cleanup remains pending"
        );
      }
    }
  }

  private runnerCleanupRunning = false;

  private async finishPendingRunnerCleanupRow(
    agent: ArchiveCheckoutAgent & {
      mode: WorktreeCleanupMode | null;
      runner_id: string;
    }
  ): Promise<void> {
    const { id, mode } = agent;
    const archive = archiveRunner(
      this.directory,
      agent,
      placementFromRow(agent)
    );
    if (archive.connection.state !== "ready") return;
    await this.runtime.stop(id, true);
    await this.streamRecorder.settleStopped(id);
    const outcome = await archiveCheckout(
      this.pool,
      this.logger,
      agent,
      mode ?? "auto",
      true,
      undefined,
      archive
    );
    const retainMetadata =
      outcome.kind === "pending" || retainsPreparationLocator(agent, outcome);
    await archive.call("session.retire", {
      session: sessionFromWire(id),
      ...(retainMetadata && { checkoutPending: true }),
    });
    if (outcome.kind === "pending") return;
    if (!retainMetadata) await this.runtime.clearDeliveryState?.(id);
    await this.pool.query(
      `UPDATE agents SET runner_cleanup_pending = false, archive_cleanup_mode = NULL, archive_checkout_state = NULL,
       runner_preparation = runner_preparation - 'pending' WHERE id = $1`,
      [id]
    );
  }

  private async finishArchivedCheckout(id: string): Promise<void> {
    const { rows } = await this.pool.query<
      ArchiveCheckoutAgent & {
        mode: WorktreeCleanupMode | null;
        runner_id: string;
      }
    >(
      `SELECT id, cwd, worktree_path AS "worktreePath", base_branch AS "baseBranch",
              worktree_branch AS "worktreeBranch", archive_cleanup_mode AS mode, runner_id,
              COALESCE((runner_preparation->'source' ? 'repository') OR (runner_preparation->'source' ? 'session'), false) AS "repositorySource",
              COALESCE(runner_preparation->'pending' = 'true'::jsonb, false) AS "preparationPending",
              COALESCE(runner_preparation #>> '{source,checkout,kind}' = 'new', false) AS "repositoryBranchCreated"
       FROM agents WHERE id = $1 AND deleted_at IS NOT NULL`,
      [id]
    );
    const agent = rows[0];
    if (!agent) return;
    await this.finishPendingRunnerCleanupRow(agent);
  }

  private async retryRunnerCleanup(): Promise<void> {
    if (this.runnerCleanupRunning) return;
    // Offline cleanup must never delay the status reconciliation loop.
    this.runnerCleanupRunning = true;
    try {
      await this.retireRevokedDeliveryState();
      const { rows } = await this.pool.query<
        ArchiveCheckoutAgent & {
          mode: WorktreeCleanupMode | null;
          runner_id: string;
        }
      >(
        `SELECT id, cwd, worktree_path AS "worktreePath", base_branch AS "baseBranch",
                worktree_branch AS "worktreeBranch", archive_cleanup_mode AS mode, runner_id,
                COALESCE((runner_preparation->'source' ? 'repository') OR (runner_preparation->'source' ? 'session'), false) AS "repositorySource",
                COALESCE(runner_preparation->'pending' = 'true'::jsonb, false) AS "preparationPending",
                COALESCE(runner_preparation #>> '{source,checkout,kind}' = 'new', false) AS "repositoryBranchCreated"
         FROM agents WHERE deleted_at IS NOT NULL AND
           (runner_cleanup_pending OR runner_preparation->'pending' = 'true'::jsonb)
           AND NOT EXISTS (
             SELECT 1 FROM pending_archive_cleanups pac WHERE pac.agent_id = agents.id
           )
         ORDER BY id`
      );
      for (const agent of rows) {
        try {
          await this.finishPendingRunnerCleanupRow(agent);
        } catch (err) {
          this.logger.warn(
            { err, agentId: agent.id },
            "Runner cleanup remains pending"
          );
        }
      }
    } finally {
      this.runnerCleanupRunning = false;
    }
  }

  permitsRunnerAgentMcp(runnerId: string): boolean {
    return this.directory.permitsAgentMcp(runnerId);
  }

  readRepoManifest(agent: AgentRecord) {
    return requestCheckoutCommand(this.checkoutReadRunners(), agent, {
      kind: "read",
      checkout: "effective",
      path: REPO_TOOL_MANIFEST_PATH,
    });
  }

  runRepoCommand(
    agent: AgentRecord,
    state: string,
    argv: string[],
    signal?: AbortSignal
  ) {
    return requestCheckoutCommand(
      this.checkoutReadRunners(),
      agent,
      {
        kind: "run",
        checkout: "effective",
        path: REPO_TOOL_MANIFEST_PATH,
        state,
        argv,
      },
      signal
    );
  }

  /** The agent's working directory: the worktree when it has one. */
  async resolveRuntimeCwd(agent: AgentRecord): Promise<string> {
    return agent.cwd;
  }

  private async getRequiredAgent(id: string): Promise<AgentRecord> {
    const agent = await this.getAgent(id);
    if (!agent) {
      throw new AgentError("Agent not found.", 404);
    }

    return agent;
  }

  private async setAgentStatus(
    id: string,
    status: AgentStatus,
    lastError: string | null,
    onUpdated?: (updatedAt: string) => void,
    expectedStatus?: AgentStatus
  ): Promise<boolean> {
    if (status !== "error") this.attentionHistory.settleBlocked(id);
    if (status === "stopped" || status === "archiving")
      this.attentionHistory.permissions(id, []);
    const result = await this.pool.query<{ updated_at: string }>(
      `
      UPDATE agents
      SET status = $2,
          last_error = $3,
          updated_at = NOW()
      WHERE id = $1
      ${expectedStatus === undefined ? "" : "AND deleted_at IS NULL AND status = $4"}
      RETURNING updated_at::text AS updated_at
      `,
      expectedStatus === undefined
        ? [id, status, lastError]
        : [id, status, lastError, expectedStatus]
    );

    if (result.rowCount !== 1) {
      if (expectedStatus !== undefined) return false;
      this.logger.warn(
        { id, status },
        "Agent status update skipped because row was missing."
      );
    } else {
      onUpdated?.(result.rows[0].updated_at);
      this.eventBus.publish(await this.getRequiredAgent(id));
      if (status === "running") this.retryLegacyMcpHost(id);
      else if (status !== "creating" && status !== "stopping")
        this.deferredLegacyMcp.delete(id);
    }
    return true;
  }

  // --- Files ---

  async listFiles(agentId: string): Promise<
    Array<{
      fileName: string;
      filePath: string;
      description: string | null;
      source: string;
      sizeBytes: number;
      createdAt: string;
    }>
  > {
    return telemetry.listFiles(this.pool, agentId, (id) =>
      this.defaultFilesDir(id)
    );
  }

  private async getArchivedAgent(id: string): Promise<AgentRecord | null> {
    const result = await this.pool.query<AgentRow>(
      `${this.baseAgentSelectSql(true)} AND id = $1`,
      [id]
    );
    const [row] = result.rows;
    return row ? this.agentFromRow(row) : null;
  }

  private baseAgentSelectSql(includeDeleted = false): string {
    return `
      SELECT
        id,
        name,
        type,
        role,
        status,
        cwd,
        runner_id,
        launch_cwd AS "launchCwd",
        worktree_path AS "worktreePath",
        worktree_branch AS "worktreeBranch",
        workspace_path AS "workspacePath",
        workspace_base_branch AS "workspaceBaseBranch",
        simulator_udid AS "simulatorUdid",
        files_dir AS "filesDir",
        agent_args AS "agentArgs",
        requested_model AS "requestedModel",
        requested_effort AS "requestedEffort",
        model,
        effort,
        speed,
        (full_access OR type = 'opencode') AS "fullAccess",
        setup_phase AS "setupPhase",
        archive_phase AS "archivePhase",
        archive_cleanup_mode AS "archiveCleanupMode",
        last_error AS "lastError",
        ${ACTIVITY_SQL} AS activity,
        ${CURRENT_TURN_SQL} AS "currentTurn",
        ${USAGE_LIMIT_SQL} AS "usageLimit",
        git_context AS "gitContext",
        git_context_stale AS "gitContextStale",
        git_context_updated_at AS "gitContextUpdatedAt",
        persona,
        parent_agent_id AS "parentAgentId",
        launched_by_agent_id AS "launchedByAgentId",
        persona_context AS "personaContext",
        review_agent_type AS "reviewAgentType",
        base_branch AS "baseBranch",
        template_id AS "templateId",
        project_id AS "projectId",
        (
          SELECT json_build_object(
            'continuationEnabled',
              COALESCE((job_runs.config ->> 'continuationEnabled')::boolean, false),
            'iteration', job_runs.chain_iteration,
            'maxIterations', (job_runs.config ->> 'maxIterations')::integer
          )
          FROM job_runs
          WHERE job_runs.agent_id = agents.id
          LIMIT 1
        ) AS "jobRun",
        cli_session_id AS "cliSessionId",
        created_at AS "createdAt",
        EXTRACT(EPOCH FROM updated_at)::text AS "updateStamp",
        updated_at AS "updatedAt"
      FROM agents
      WHERE ${includeDeleted ? "TRUE" : "deleted_at IS NULL"}
    `;
  }

  private newAgentId(): string {
    return `agt_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  }

  private defaultFilesDir(agentId: string): string {
    return path.join(this.config.filesRoot, agentId);
  }

  private async setSetupPhase(id: string, phase: SetupPhase): Promise<void> {
    await this.pool.query(
      `UPDATE agents SET setup_phase = $2, updated_at = NOW() WHERE id = $1`,
      [id, phase]
    );
    this.eventBus.publish(await this.getRequiredAgent(id));
  }

  private async setArchivePhase(
    id: string,
    phase: ArchivePhase
  ): Promise<void> {
    await this.pool.query(
      `UPDATE agents SET archive_phase = $2, updated_at = NOW() WHERE id = $1`,
      [id, phase]
    );
  }

  private archiveDeps(): ArchiveDeps {
    return {
      pool: this.pool,
      logger: this.logger,
      runtime: this.runtime,
      runners: this.directory,
      diffStatsRefresher: this.diffStatsRefresher,
      getAgent: (id) => this.getAgent(id),
      getRequiredAgent: (id) => this.getRequiredAgent(id),
      setAgentStatus: async (id, status, lastError) => {
        await this.setAgentStatus(id, status, lastError);
      },
      beginStopStream: (id) => this.streamRecorder.beginStop(id),
      settleStream: (id) => this.streamRecorder.settleStopped(id),
      setArchivePhase: (id, phase) => this.setArchivePhase(id, phase),
      claimArchive: (id, claim) =>
        this.terminateLifecycle(
          id,
          claim,
          this.recyclingHosts.has(id) || this.hasRunnerDrainReceipt(id)
        ),
      onArchiveCleanupChanged: (agentId) =>
        this.notifyArchiveCleanupChanged(agentId),
      scheduleArchiveCleanup: () => {
        void this.archiveCleanup
          .scheduleNext()
          .catch((err) =>
            this.logger.warn(
              { err },
              "Could not schedule archive cleanup retry"
            )
          );
      },
      ...(this.archiveCleanupClock && { now: this.archiveCleanupClock.now }),
      ...(this.holds && {
        waitForRunner: async (agent: AgentRecord) => {
          const runnerId = runnerIdForPlacement(agent.placement);
          if (!runnerId || !this.holds!.isHeld(runnerId)) return true;
          await this.holds!.wait(runnerId, "stop");
          const current = await this.getAgent(agent.id);
          return current?.status === "archiving" && current.cwd === agent.cwd;
        },
        whileFenced: <T>(agent: AgentRecord, request: () => Promise<T>) =>
          this.whileFenced(agent, request, "stop"),
      }),
    };
  }
}

/**
 * An agent's activity as its rows state it, on the unaliased `agents` row.
 * Its status wins while it is starting or not running; then an open question
 * or form for people; then a newest turn that failed. A turn cut by a restart
 * or a deliberate stop (stop, archive) is an interruption, not a failure, as
 * the stream shows it too. A turn
 * running right now is the runtime's to say: see withLiveActivity.
 */
/**
 * The newest turn's block and the thread it sits in, while that turn is
 * still open. ACP's live turn state checks whether to expose it: see
 * withLiveActivity.
 */
const CURRENT_TURN_SQL = `(
          SELECT json_build_object('blockId', b.id, 'threadId', b.thread_id, 'streamId', b.stream_id)
            FROM (
              SELECT t.payload FROM agent_stream_events t
               WHERE t.agent_id = agents.id AND t.kind = 'turn'
               ORDER BY t.seq DESC LIMIT 1
            ) newest
            JOIN blocks b ON b.id = (newest.payload->>'blockId')::uuid
           WHERE newest.payload->>'state' = 'started'
        )`;

/**
 * The provider's usage limit stopped the newest turn: when it lifts, as the
 * engine said. Null otherwise, and once a later turn starts.
 */
const USAGE_LIMIT_SQL = `(
          SELECT json_build_object('resetsAt', newest.payload->>'resetsAt')
            FROM (
              SELECT t.payload FROM agent_stream_events t
               WHERE t.agent_id = agents.id AND t.kind = 'turn'
               ORDER BY t.seq DESC LIMIT 1
            ) newest
           WHERE newest.payload->>'errorKind' = '${QUOTA_EXHAUSTED}'
             AND agents.status = 'running'
        )`;

const ACTIVITY_SQL = `CASE
          WHEN status = 'creating' THEN 'starting'
          WHEN status = 'error' THEN 'blocked'
          WHEN status <> 'running' THEN 'stopped'
          WHEN setup_phase IS NOT NULL THEN 'starting'
          WHEN EXISTS (
            SELECT 1 FROM blocks b
             WHERE b.author_kind = 'agent' AND b.author_agent_id = agents.id
               AND b.to_agent_id IS NULL AND ${OPEN_INPUT_SQL}
          ) THEN 'waiting'
          WHEN COALESCE((
            SELECT t.payload->>'error' FROM agent_stream_events t
             WHERE t.agent_id = agents.id AND t.kind = 'turn'
             ORDER BY t.seq DESC LIMIT 1
          ) NOT IN ('${INTERRUPTED_BY_RESTART}', '${STOPPED_ON_REQUEST}'), false) THEN 'blocked'
          ELSE 'idle'
        END`;

function sameGitContext(
  a: AgentGitContext | null,
  b: AgentGitContext | null
): boolean {
  if (!a || !b) return a === b;
  return (
    a.repoRoot === b.repoRoot &&
    a.branch === b.branch &&
    a.worktreePath === b.worktreePath &&
    a.worktreeName === b.worktreeName &&
    a.isWorktree === b.isWorktree &&
    (a.repoIconPath ?? null) === (b.repoIconPath ?? null)
  );
}

function isUpdateFenced(error: unknown) {
  return (
    error instanceof RunnerUpdateFenced ||
    (error instanceof RunnerCallError && error.code === "fenced")
  );
}

/**
 * A refused `set_workspace` as the app answers it: a status the runner
 * recorded (main's 400s), 403 for a revoked runner, else 409 as before.
 */
function selectionError(error: unknown): Error {
  if (error instanceof AgentError) return error;
  if (error instanceof RunnerRevoked) return new AgentError(error.message, 403);
  const message = errorMessage(error);
  if (error instanceof RunnerCallError) {
    const status = (error.details as { status?: unknown } | undefined)?.status;
    if (typeof status === "number") return new AgentError(message, status);
  }
  return new AgentError(message, 409);
}
