/**
 * A live session's config options (model, effort, mode) and what an agent
 * has used. Served by `/api/v1/agents/:id/config`, `/api/v1/agents/:id/usage`
 * and `/api/v1/usage/plans`.
 */

/** One value a select option can take; `group` is the engine's heading for it. */
export type AgentConfigChoice = {
  value: string;
  name: string;
  description?: string;
  recommended?: boolean;
  group?: string;
};

/** A select option the engine publishes on its ACP session. */
export type AgentConfigOption = {
  id: string;
  name: string;
  description?: string;
  /** ACP's semantic category: `model`, `thought_level`, `mode`, or the engine's own. */
  category: string | null;
  currentValue: string;
  choices: AgentConfigChoice[];
};

export type AgentConfigResponse = {
  /** False without a live session; `options` is then empty. */
  running: boolean;
  options: AgentConfigOption[];
};

export type AgentConfigUpdateRequest = { configId: string; value: string };

export type TokenCounts = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Every kind together. */
  total: number;
};

export type AgentUsageResponse = {
  /** An active session's last report, separate from the account used for resets. */
  quota?: import("@dispatch/runner-protocol/contract").SessionQuota;
  /** How full the context window was at the newest report; null before any. */
  context: { used: number; size: number } | null;
  /** The engine's running cost for the current session, when it reports one (Claude). */
  sessionCost: { amount: number; currency: string } | null;
  /** Tokens this agent's current session has used, across models. */
  session: TokenCounts;
  /** Tokens per model this session, largest first. */
  byModel: Array<{ model: string; tokens: TokenCounts }>;
};

export type {
  PlanWindow,
  PlanSpend,
  PlanLimitResets,
  PlanCredits,
  ProviderPlan,
  ProviderPlansResponse,
} from "@dispatch/runner-protocol/engine-plans";

/** Lead time before a Codex reset credit expires when Dispatch auto-applies it. */
export const CODEX_AUTO_RESET_LEAD_TIME_MINUTES = 30;

export type CodexAutoResetLastAttempt = {
  /** ISO timestamp when the automatic reset attempt finished. */
  at: string;
  /** Outcome of the attempt. */
  status: "applied" | "nothing_to_reset" | "no_credit" | "error";
  /** Number of quota windows reset when status is "applied". */
  windowsReset?: number;
  /** Reset credit id targeted, when known. */
  creditId?: string | null;
  /** Reset credit title, when known. */
  creditTitle?: string | null;
  /** Error message when status is "error". */
  error?: string | null;
};

export type CodexAutoResetSettings = {
  enabled: boolean;
  /** Minutes before credit expiry when Dispatch auto-applies the reset. */
  leadTimeMinutes: number;
  /** Outcome of the most recent automatic reset attempt for this runner, if any. */
  lastAttempt: CodexAutoResetLastAttempt | null;
};

export type CodexAutoResetUpdateRequest = {
  enabled: boolean;
};
