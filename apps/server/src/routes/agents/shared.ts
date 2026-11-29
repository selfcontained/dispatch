import type { RedeemCodexReset } from "../../agents/codex-reset.js";
import type { ProviderPlansResponse } from "@dispatch/shared";
import type { FastifyBaseLogger, FastifyReply } from "fastify";
import type { Pool } from "pg";
import type WebSocket from "ws";

import type { AgentManager, AgentRecord } from "../../agents/manager.js";
import type { CodexResetOutcome } from "@dispatch/runner-protocol/engine-plans";
import type { DiffStatsRefresher } from "../../agents/diff-stats-refresher.js";
import type { StreamService } from "../../chat/service.js";
import type { PublishUiEvent } from "../../server/ui-events.js";

export const AGENT_INITIAL_PROMPT_MAX_CHARS = 16_000;
export const CODEX_FULL_ACCESS_ARG =
  "--dangerously-bypass-approvals-and-sandbox";
export const CLAUDE_FULL_ACCESS_ARG = "--dangerously-skip-permissions";

export type AgentRouteDeps = {
  pool: Pool;
  riskExplanations?: import("../../agents/merge-risk/explanations.js").RiskExplanations;
  pullRequests?: import("../../agents/pull-request-refresher.js").PullRequestRefresher;
  appLog: FastifyBaseLogger;
  agentManager: AgentManager;
  publishUiEvent: PublishUiEvent;
  subscribeUiEvents: (
    stream: NodeJS.WritableStream,
    sessionId?: string | null
  ) => () => void;
  sendUiSnapshot: (
    stream: NodeJS.WritableStream,
    agents: Array<AgentRecord & { hasStream: boolean }>
  ) => void;
  ackWebNotification: (notificationId: string) => boolean;
  clearFocusedAgents: () => void;
  setFocusedAgent: (agentId: string) => void;
  /** An app session's presence heartbeat, carried on the focus request. */
  reportPresence?: (
    sessionId: string,
    beat: import("../../presence-tracker.js").PresenceHeartbeat
  ) => void;
  withStreamFlag: <T extends AgentRecord>(
    agent: T
  ) => T & { hasStream: boolean };
  handleAgentError: (reply: FastifyReply, error: unknown) => FastifyReply;
  startStream: (agentId: string, port: number) => Promise<void>;
  stopStream: (agentId: string, description: string | null) => void;
  hasStream: (agentId: string) => boolean;
  addStreamViewer: (
    agentId: string,
    stream: NodeJS.WritableStream
  ) => () => void;
  observeCheckout?: (agent: AgentRecord) => void;
  diffStatsRefresher: DiffStatsRefresher;
  onArchivedAgentsDeleted: (deletedIds: string[]) => void;
  onArchiveError: (agentId: string, error: unknown) => void;
  trackArchivePromise: (agentId: string, archivePromise: Promise<void>) => void;
  sendAgentPrompt: (agentId: string, prompt: string) => Promise<void>;
  /**
   * Delivers a user-fired prompt (quick phrase, shortcut pin) as a Chat
   * message; see `routes/agents/prompt-routes.ts`.
   */
  chat: StreamService;
  /** Subscription plan usage; tests inject one so nothing reads a real login. */
  providerPlans?: ((request?: {
    force?: boolean;
  }) => Promise<ProviderPlansResponse>) & { invalidate?: () => void };
  /** Spends a Codex limit reset; tests inject one so nothing reaches ChatGPT. */
  usageForRunner?: (id: string) => {
    providerPlans: NonNullable<AgentRouteDeps["providerPlans"]>;
    redeemCodexReset: RedeemCodexReset;
  };
  usageForAgent?: (id: string) => Promise<{
    providerPlans: NonNullable<AgentRouteDeps["providerPlans"]>;
    redeemCodexReset: RedeemCodexReset;
  }>;
  redeemCodexReset?: RedeemCodexReset;
  consumeCodexReset?: () => Promise<CodexResetOutcome>;
  /**
   * An agent created with `taskId` is briefed on the task and becomes its
   * assignee; absent (tests), `taskId` is refused.
   */
  tasks?: {
    briefingFor: (taskId: string) => Promise<{
      projectId: string;
      text: string;
      name: string;
      /** Files the text names by path, handed to the created agent. */
      references?: Array<{ source: string; name: string }>;
    }>;
    reserveAgentCreation?: (taskId: string) => Promise<() => void>;
    assignCreated: (taskId: string, agentId: string) => Promise<void>;
  };
  /** Read per click: the flag is a cold path and must not be cached stale. */
};

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function decodeClientMessage(
  buffer: WebSocket.RawData
):
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "interaction"; interaction: "scroll" }
  | null {
  try {
    const asString = typeof buffer === "string" ? buffer : buffer.toString();
    const parsed = JSON.parse(asString) as {
      type?: unknown;
      data?: unknown;
      cols?: unknown;
      rows?: unknown;
      interaction?: unknown;
    };
    if (parsed.type === "input" && typeof parsed.data === "string") {
      return { type: "input", data: parsed.data };
    }
    if (
      parsed.type === "resize" &&
      typeof parsed.cols === "number" &&
      typeof parsed.rows === "number"
    ) {
      return {
        type: "resize",
        cols: parsed.cols,
        rows: parsed.rows,
      };
    }
    if (parsed.type === "interaction" && parsed.interaction === "scroll") {
      return { type: "interaction", interaction: parsed.interaction };
    }
    return null;
  } catch {
    return null;
  }
}
