/**
 * Runtime-free wire contract for the `/api/v1/events` SSE stream.
 *
 * `SharedUiEvent` covers every member both sides can agree on. Four members
 * are deliberately left out and stay declared per side — see the comment on
 * `SharedUiEvent` for why.
 */

import type {
  StreamChangedEvent,
  StreamEntryEvent,
  StreamReadEvent,
} from "./block-types.js";
import type { MacAppUpdateSnapshot } from "./mac-app-update-types.js";

/** The kinds of report the server keeps from each runner. */
export type RunnerSnapshotKind =
  | "github-login"
  | "engine-logins"
  | "engines"
  | "engine-status"
  | "model-catalogs"
  | "plugins"
  | "github"
  | "health"
  | "pull-requests";

/**
 * The SSE members both sides agree on.
 *
 * NOT here, on purpose — each side declares these four itself because the
 * payload types genuinely differ:
 *   - `snapshot` / `agent.upsert` — `AgentRecord` lives in `./agent-record.js`,
 *     but the web client models the same rows with
 *     a deliberately lenient `Agent` that relaxes the always-sent columns to
 *     optional.
 *   - `agent.diff_state_changed` — web's `DiffStats` makes `excludingTests`
 *     optional so an older server can still drive a newer bundle.
 *   - `release.cached_info_changed` — `ReleaseInfoSnapshot` is declared in a
 *     runtime server module, so it cannot move here as-is; web type-imports
 *     it across the boundary instead.
 */
/** Long-running engine or plugin action started from the UI. */
export type EngineActionKind =
  | "install"
  | "update"
  | "plugin_install"
  | "plugin_update";

/** Lifecycle phase reported by the server for an engine/plugin action. */
export type EngineActionPhase =
  | "starting"
  | "running"
  | "verifying"
  | "done"
  | "failed";

/** Server→web progress event for engine and plugin install/update work. */
export type EngineActionEvent = {
  type: "engine_action.changed";
  runnerId: string;
  engine: string;
  action: EngineActionKind;
  phase: EngineActionPhase;
  label: string;
  /** Zero-based current step when discrete steps are known. */
  step?: number;
  /** Total steps when discrete steps are known. */
  totalSteps?: number;
  error?: string;
};

export type SharedUiEvent =
  | { type: "agent.checkout_changed"; agentId: string }
  | { type: "heartbeat" }
  | {
      type: "runners.changed";
      /**
       * The runner report that changed; absent when something else about the
       * runners did (a connection, an update), so a client rereads them all.
       */
      snapshot?: RunnerSnapshotKind;
    }
  | EngineActionEvent
  | { type: "attention.history_changed" }
  | {
      type: "routing.pending";
      streamId: string;
      pending: import("./chat-types.js").RoutingPending[];
    }
  | { type: "routing.metadata_changed"; streamId: string }
  | {
      type: "routing.config_changed";
      mode: "off" | "shadow" | "active";
      configured: boolean;
    }
  | {
      type: "agent.pull_requests_changed";
      agentId: string;
      pullRequests: import("./pull-requests.js").AgentPullRequest[];
    }
  | { type: "agent.deleted"; agentId: string }
  | import("./preview-types.js").PreviewUiEvent
  | { type: "archive_cleanup.changed"; agentId: string }
  | { type: "files.changed"; agentId: string }
  | { type: "files.seen"; agentId: string; keys: string[] }
  /**
   * Ephemeral: an agent invoked an MCP tool. Not persisted, not fetched;
   * feeds the presence strip's tool blip.
   */
  | { type: "agent.tool_invoked"; agentId: string; tool: string; at: string }
  | StreamChangedEvent
  | StreamEntryEvent
  | StreamReadEvent
  | { type: "job.changed" }
  | { type: "template.changed" }
  | { type: "project.changed" }
  | { type: "brain.changed"; repoRoot: string }
  /** A project's task board changed; `taskId` is omitted for column changes. */
  | { type: "task.changed"; projectId: string; taskId?: string }
  /** An engine published a model list that changed the catalog for its type. */
  | { type: "agent_models.changed"; agentType: string }
  /** Subscription plan usage updated asynchronously (e.g. background Antigravity probe). */
  | { type: "usage_plans.changed" }
  | { type: "codex_auto_reset.changed"; runnerId: string }
  /** The macOS menu app connected, disconnected, or reported update progress. */
  | { type: "mac_app.update_changed"; update: MacAppUpdateSnapshot }
  /**
   * Something needs the user while they're in the app: sent only to the
   * active sessions not already viewing the agent. Shown as a toast.
   */
  | {
      type: "attention.toast";
      toastId: string;
      agentId: string;
      agentName: string;
      /** What needs the user, which sets how the toast looks. */
      kind: "question" | "form" | "secret" | "approval" | "blocked" | "notice";
      message: string;
      /** The question or form to open; null opens the agent. */
      target: {
        streamId: string;
        threadId: string | null;
        blockId: string;
      } | null;
    }
  | {
      type: "notification";
      notificationId: string;
      agentId: string;
      agentName: string;
      eventType: string;
      message: string;
    };

/** Recent human-directed attention, independent of notification delivery. */
export type AttentionHistoryItem = Omit<
  Extract<SharedUiEvent, { type: "attention.toast" }>,
  "kind"
> & {
  kind: "question" | "form" | "secret" | "approval" | "blocked";
  createdAt: string;
  settled: boolean;
};
