import { execFile } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { open, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { childProcessEnv } from "../shared/process/child-environment.js";

import {
  CodexResetError,
  type CodexResetOutcome,
  type RefreshFailureReason,
} from "@dispatch/runner-protocol/engine-plans";
import {
  probeAntigravityStatusLine,
  type AntigravityStatusLine,
} from "./antigravity-statusline.js";
import { findEngineBin } from "./engine-availability.js";
export {
  CodexResetError,
  type CodexResetOutcome,
} from "@dispatch/runner-protocol/engine-plans";
import type {
  PlanLimitResets,
  PlanSpend,
  PlanWindow,
  ProviderPlan,
  ProviderPlansResponse,
} from "@dispatch/runner-protocol/engine-plans";

/**
 * How much of their subscription plans the engines' logins have used: the
 * 5-hour and weekly windows, and spend where the plan has it.
 *
 * Claude: Anthropic's OAuth usage endpoint, called with the token Claude
 * Code is already signed in with (its credentials file, or the macOS
 * Keychain). The token is used as found and never refreshed: refresh tokens
 * rotate, so spending one would sign Claude Code out. Falls back to the
 * report Claude Code's own /usage cached in `.claude.json`.
 *
 * Codex: ChatGPT's usage endpoint with Codex's existing login, falling back
 * to the newest `rate_limits` in `$CODEX_HOME/sessions`.
 */

type JsonObject = Record<string, unknown>;

export type ProviderPlanOptions = {
  now?: Date;
  /** Workload reads require a live account-bound report. CLI caches have no
   * reliable account attribution across sign-ins. */
  liveOnly?: boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  read?: (file: string) => Promise<string>;
  /** Newest Codex rollout files first. */
  codexFiles?: () => Promise<string[]>;
  /** The end of a rollout, where its newest events are. */
  readTail?: (file: string) => Promise<string>;
  fetchUsage?: typeof fetch;
  /** Claude Code's login as it sits in the macOS Keychain. */
  readKeychain?: () => Promise<string>;
  /** Configured Antigravity CLI path (or null when missing/unconfigured). */
  antigravityBin?: string | null;
  /** Whether Antigravity is currently enabled in Settings; defaults to true when omitted. */
  antigravityEnabled?: () => boolean | Promise<boolean>;
  /** Cache TTL for Antigravity probes (default 15 minutes). */
  antigravityCacheMs?: number;
  /** Minimum interval between explicit Antigravity refreshes (default 60 seconds). */
  antigravityForceFloorMs?: number;
  /** Short wait budget on a cold/forced Antigravity probe before returning (default 1,000ms). */
  antigravityBudgetMs?: number;
  /** Budget on an explicit user Refresh click (default 4,000ms). */
  antigravityForceBudgetMs?: number;
  /** Called only when an asynchronous background Antigravity refresh updates the report. */
  onBackgroundReport?: (report: ProviderPlansResponse) => unknown;
  /** Test seam: probe Antigravity's status-line payload. */
  probeAntigravity?: (bin: string) => Promise<AntigravityStatusLine | null>;
  /**
   * The engine's own sign-in answer, asked only when the status line is still
   * authenticating with no account: on a busy machine that is startup, not a
   * sign-out. False confirms signed out; true or null keeps the last report.
   * Omitted, the status line's word stands.
   */
  antigravitySignedIn?: () => Promise<boolean | null>;
  /** Told why a refresh failed. Never given a token or a provider body. */
  log?: { warn: (fields: Record<string, unknown>, message: string) => void };
};

function object(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numericBalance(value: unknown): number | null {
  const number = typeof value === "string" ? Number(value) : value;
  return finiteNumber(number);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function planName(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  return raw
    .split(/[_-]+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function durationLabel(minutes: number | null, fallback: string): string {
  if (minutes === null || minutes <= 0) return fallback;
  if (minutes % 10_080 === 0) {
    const weeks = minutes / 10_080;
    return weeks === 1 ? "Weekly" : `${weeks}-week`;
  }
  if (minutes % 1_440 === 0) return `${minutes / 1_440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

function window(
  id: string,
  label: string,
  usedPercent: unknown,
  resetsAt: unknown,
  severity?: unknown
): PlanWindow | null {
  const used = finiteNumber(usedPercent);
  if (used === null) return null;
  const level = text(severity);
  return {
    id,
    label,
    usedPercent: Math.max(0, Math.min(100, used)),
    resetsAt:
      typeof resetsAt === "number"
        ? new Date(resetsAt * 1_000).toISOString()
        : text(resetsAt),
    ...(level ? { severity: level } : {}),
  };
}

function parseMoney(value: unknown): number | null {
  const money = object(value);
  const amount = finiteNumber(money?.amount_minor);
  const exponent = finiteNumber(money?.exponent);
  if (amount === null || exponent === null) return null;
  return amount / 10 ** exponent;
}

function observationTime(value: string | null): number {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? timestamp : 0;
}

const NO_CLAUDE_REPORT = "No Claude plan usage has been reported yet.";
const NO_CODEX_REPORT = "No Codex plan usage has been reported yet.";
const NO_ANTIGRAVITY_REPORT =
  "No Antigravity plan usage has been reported yet.";

function antigravityWindowLabel(key: string, explicit?: string): string {
  if (explicit) return explicit;
  const parts = key.split(/[_-]+/).filter(Boolean);
  return parts
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === "3p") return "3rd-party";
      if (lower === "5h") return "5-hour";
      if (lower === "weekly") return "weekly";
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

function antigravityWindowRank(key: string): number {
  const lower = key.toLowerCase();
  const group = lower.startsWith("gemini") ? 0 : lower.startsWith("3p") ? 2 : 1;
  const span = lower.endsWith("5h") ? 0 : lower.endsWith("weekly") ? 1 : 2;
  return group * 10 + span;
}

const ANTIGRAVITY_NOT_ENABLED = "Antigravity is not enabled in Settings.";
const ANTIGRAVITY_NOT_INSTALLED =
  "Antigravity is not installed on this machine.";
const ANTIGRAVITY_NOT_SIGNED_IN =
  "Antigravity is not signed in on this machine.";
const ANTIGRAVITY_CHECKING = "Checking Antigravity plan usage…";
const ANTIGRAVITY_REFRESH_FAILED = "Could not refresh Antigravity plan usage.";

const DEFAULT_ANTIGRAVITY_CACHE_MS = 15 * 60_000;
const DEFAULT_ANTIGRAVITY_FORCE_FLOOR_MS = 60_000;
const DEFAULT_ANTIGRAVITY_BUDGET_MS = 1_000;
const DEFAULT_ANTIGRAVITY_FORCE_BUDGET_MS = 4_000;

type AntigravityLoadOutcome = {
  plan: ProviderPlan;
  status?: AntigravityStatusLine | null;
  /** True only when disabled/missing/signed-out so prior cached windows clear. */
  clearPrevious: boolean;
  /** True when fresh quota windows were read cleanly. */
  ok: boolean;
};

/** No account and no quota yet: signed out, or `agy` still starting up. */
function looksSignedOut(status: AntigravityStatusLine | null): boolean {
  return (
    !!status &&
    status.agentState === "authenticating" &&
    !status.email &&
    Object.keys(status.quota).length === 0
  );
}

function antigravityUnavailable(
  unavailableReason: string,
  plan: string | null = null
): ProviderPlan {
  return {
    engine: "antigravity",
    plan,
    observedAt: null,
    windows: [],
    unavailableReason,
  };
}

/** Antigravity's subscription quota from `agy`'s status-line hook. */
export function parseAntigravityStatusLinePlan(
  status: AntigravityStatusLine | null,
  observedAt: string | null
): ProviderPlan {
  if (!status) {
    return antigravityUnavailable(ANTIGRAVITY_REFRESH_FAILED);
  }
  const quotaEntries = Object.entries(status.quota).sort(([a], [b]) => {
    const diff = antigravityWindowRank(a) - antigravityWindowRank(b);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  if (looksSignedOut(status)) {
    return antigravityUnavailable(ANTIGRAVITY_NOT_SIGNED_IN);
  }
  const windows: PlanWindow[] = [];
  for (const [key, bucket] of quotaEntries) {
    const label = antigravityWindowLabel(key, bucket.label);
    const usedPercent = Math.round((1 - bucket.remainingFraction) * 1000) / 10;
    const item = window(key, label, usedPercent, bucket.resetsAt);
    if (item) windows.push(item);
  }
  if (windows.length === 0) {
    return antigravityUnavailable(NO_ANTIGRAVITY_REPORT, status.planTier);
  }
  return {
    engine: "antigravity",
    plan: status.planTier,
    observedAt,
    source: "live",
    windows,
  };
}

async function isAntigravityEnabled(
  options: ProviderPlanOptions
): Promise<boolean> {
  if (!options.antigravityEnabled) return true;
  return Boolean(await options.antigravityEnabled());
}

async function loadAntigravityOutcome(
  options: ProviderPlanOptions,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  now: Date
): Promise<AntigravityLoadOutcome> {
  try {
    if (!(await isAntigravityEnabled(options))) {
      return {
        plan: antigravityUnavailable(ANTIGRAVITY_NOT_ENABLED),
        clearPrevious: true,
        ok: false,
      };
    }
    if (options.antigravityBin === null) {
      return {
        plan: antigravityUnavailable(ANTIGRAVITY_NOT_INSTALLED),
        clearPrevious: true,
        ok: false,
      };
    }
    const agyEnv = env.HOME ? env : { ...env, HOME: homeDir };
    const bin = options.probeAntigravity
      ? (options.antigravityBin ?? "agy")
      : await findEngineBin(options.antigravityBin ?? "agy", agyEnv);
    if (!bin) {
      return {
        plan: antigravityUnavailable(ANTIGRAVITY_NOT_INSTALLED),
        clearPrevious: true,
        ok: false,
      };
    }
    const status = options.probeAntigravity
      ? await options.probeAntigravity(bin)
      : await probeAntigravityStatusLine({
          bin,
          env: agyEnv,
          now,
        });
    if (
      looksSignedOut(status) &&
      options.antigravitySignedIn &&
      (await options.antigravitySignedIn().catch(() => null)) !== false
    ) {
      // Signed in, but `agy` had not finished starting: keep the last report.
      return {
        plan: antigravityUnavailable(ANTIGRAVITY_REFRESH_FAILED),
        status: null,
        clearPrevious: false,
        ok: false,
      };
    }
    const plan = parseAntigravityStatusLinePlan(status, now.toISOString());
    const clearPrevious = looksSignedOut(status);
    return {
      plan,
      status,
      clearPrevious,
      ok: !plan.unavailableReason && plan.windows.length > 0,
    };
  } catch (error) {
    options.log?.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "could not refresh Antigravity plan usage"
    );
    return {
      plan: antigravityUnavailable(ANTIGRAVITY_REFRESH_FAILED),
      clearPrevious: false,
      ok: false,
    };
  }
}

async function raceWithBudget<T>(
  promise: Promise<T>,
  budgetMs: number,
  onTimeout: () => T
): Promise<{ timedOut: boolean; value: T }> {
  if (budgetMs <= 0) {
    return { timedOut: true, value: onTimeout() };
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ timedOut: true; value: T }>((resolve) => {
    timer = setTimeout(
      () => resolve({ timedOut: true, value: onTimeout() }),
      budgetMs
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function mergePreviousPlan(
  previous: ProviderPlan | undefined,
  plan: ProviderPlan,
  clearPrevious = false
): ProviderPlan {
  if (
    !clearPrevious &&
    previous &&
    plan.unavailableReason &&
    observationTime(previous.observedAt) > observationTime(plan.observedAt)
  ) {
    return { ...previous, unavailableReason: plan.unavailableReason };
  }
  return plan;
}

/** Claude's utilization, as the OAuth endpoint returns it or `.claude.json` caches it. */
export function parseClaudeUtilization(
  utilization: unknown,
  observedAt: string | null
): ProviderPlan {
  const root = object(utilization);
  const limits = Array.isArray(root?.limits) ? root.limits : [];
  const windows: PlanWindow[] = [];
  for (const value of limits) {
    const limit = object(value);
    const kind = text(limit?.kind);
    const modelName = text(object(object(limit?.scope)?.model)?.display_name);
    const label =
      kind === "session"
        ? "5-hour"
        : kind === "weekly_all"
          ? "Weekly"
          : kind === "weekly_scoped" && modelName
            ? `${modelName} weekly`
            : planName(kind);
    const item =
      kind && label
        ? window(
            kind + (modelName ? `:${modelName}` : ""),
            label,
            limit?.percent,
            limit?.resets_at,
            limit?.severity
          )
        : null;
    if (item) windows.push(item);
  }
  if (windows.length === 0) {
    const fiveHour = object(root?.five_hour);
    const weekly = object(root?.seven_day);
    const first = window(
      "session",
      "5-hour",
      fiveHour?.utilization,
      fiveHour?.resets_at
    );
    const second = window(
      "weekly_all",
      "Weekly",
      weekly?.utilization,
      weekly?.resets_at
    );
    if (first) windows.push(first);
    if (second) windows.push(second);
  }
  const spendValue = object(root?.spend);
  const used = parseMoney(spendValue?.used);
  const limit = parseMoney(spendValue?.limit);
  const currency = text(object(spendValue?.used)?.currency);
  const enabled = spendValue?.enabled;
  const disabledReason = text(spendValue?.disabled_reason);
  const spend: PlanSpend | undefined =
    used !== null && limit !== null && currency
      ? {
          used,
          limit,
          currency,
          ...(typeof enabled === "boolean" ? { enabled } : {}),
          ...(enabled === false && disabledReason ? { disabledReason } : {}),
        }
      : undefined;
  return {
    engine: "claude",
    plan: null,
    observedAt,
    windows,
    ...(spend ? { spend } : {}),
    ...(windows.length === 0 && !spend
      ? { unavailableReason: NO_CLAUDE_REPORT }
      : {}),
  };
}

/** The report Claude Code's interactive /usage left in `.claude.json`. */
export function parseClaudeCache(raw: string): ProviderPlan {
  try {
    const cache = object(object(JSON.parse(raw))?.cachedUsageUtilization);
    const fetchedAtMs = finiteNumber(cache?.fetchedAtMs);
    return parseClaudeUtilization(
      cache?.utilization,
      fetchedAtMs === null ? null : new Date(fetchedAtMs).toISOString()
    );
  } catch {
    return parseClaudeUtilization(null, null);
  }
}

/** The newest `rate_limits` in a Codex rollout (JSONL). */
export function parseCodexRollout(raw: string): ProviderPlan {
  let latest: { timestamp: string | null; value: JsonObject } | null = null;
  for (const line of raw.split("\n")) {
    if (!line.includes("rate_limits")) continue;
    try {
      const entry = object(JSON.parse(line));
      if (entry?.type !== "event_msg") continue;
      const payload = object(entry.payload);
      const limits = object(payload?.rate_limits);
      if (payload?.type !== "token_count" || !limits) continue;
      const timestamp = text(entry.timestamp);
      if (
        !latest ||
        observationTime(timestamp) >= observationTime(latest.timestamp)
      ) {
        latest = { timestamp, value: limits };
      }
    } catch {
      // A partial first line (the tail starts mid-line) or a corrupt one.
    }
  }
  if (!latest) {
    return {
      engine: "codex",
      plan: null,
      observedAt: null,
      source: "local",
      windows: [],
      unavailableReason: NO_CODEX_REPORT,
    };
  }
  const windows: PlanWindow[] = [];
  for (const [id, fallback] of [
    ["primary", "Primary limit"],
    ["secondary", "Secondary limit"],
  ] as const) {
    const value = object(latest.value[id]);
    const item = window(
      id,
      durationLabel(finiteNumber(value?.window_minutes), fallback),
      value?.used_percent,
      value?.resets_at
    );
    if (item) windows.push(item);
  }
  return {
    engine: "codex",
    plan: planName(latest.value.plan_type),
    observedAt: latest.timestamp,
    source: "local",
    windows,
    ...codexCredits(latest.value.credits),
    ...("rate_limit_reached_type" in latest.value ||
    "spend_control_reached" in latest.value
      ? {
          limitReached:
            Boolean(latest.value.rate_limit_reached_type) ||
            latest.value.spend_control_reached === true,
        }
      : {}),
    ...(windows.length === 0 ? { unavailableReason: NO_CODEX_REPORT } : {}),
  };
}

/** Credits that reset a reached limit early; the endpoint gives counts, no expiry. */
function codexLimitResets(value: unknown): Pick<ProviderPlan, "limitResets"> {
  const resets = object(value);
  const available = finiteNumber(resets?.available_count);
  if (available === null) return {};
  return {
    limitResets: {
      available,
      applicable: finiteNumber(resets?.applicable_available_count) ?? 0,
    },
  };
}

function codexCredits(value: unknown): Pick<ProviderPlan, "credits"> {
  const credits = object(value);
  const balance = numericBalance(credits?.balance);
  return credits && (credits.has_credits === true || balance !== null)
    ? { credits: { balance, unlimited: credits.unlimited === true } }
    : {};
}

/** How many of the newest rollouts are read looking for a report. */
const CODEX_ROLLOUTS_READ = 12;
/** Rate limits come with every model response; the end of a file has the newest. */
const ROLLOUT_TAIL_BYTES = 512 * 1024;

function codexSessionsDir(env: NodeJS.ProcessEnv, homeDir: string): string {
  return path.join(
    env.CODEX_HOME?.trim() || path.join(homeDir, ".codex"),
    "sessions"
  );
}

/**
 * The newest rollouts, newest first. Codex files them under
 * `sessions/YYYY/MM/DD/`, so the newest are found by walking the date
 * directories in reverse and stopping once there are enough.
 */
async function newestCodexRollouts(root: string, limit: number) {
  const found: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    names.sort().reverse();
    for (const name of names) {
      const full = path.join(dir, name);
      if (depth < 3) {
        if (found.length >= limit) return;
        await walk(full, depth + 1);
      } else if (name.endsWith(".jsonl")) found.push(full);
    }
  }
  await walk(root, 0);
  const withTimes = await Promise.all(
    found.map(async (file) => {
      try {
        return { file, at: (await stat(file)).mtimeMs };
      } catch {
        return { file, at: 0 };
      }
    })
  );
  return withTimes
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
    .map((f) => f.file);
}

async function readTail(file: string): Promise<string> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, ROLLOUT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

async function loadCodexPlan(
  options: ProviderPlanOptions,
  env: NodeJS.ProcessEnv,
  homeDir: string
): Promise<ProviderPlan> {
  const files = await (options.codexFiles
    ? options.codexFiles()
    : newestCodexRollouts(codexSessionsDir(env, homeDir), CODEX_ROLLOUTS_READ));
  let newest: ProviderPlan | null = null;
  for (const file of files) {
    try {
      const plan = parseCodexRollout(
        await (options.readTail ?? readTail)(file)
      );
      if (
        plan.windows.length > 0 &&
        (!newest ||
          observationTime(plan.observedAt) > observationTime(newest.observedAt))
      ) {
        newest = plan;
      }
    } catch {
      // Unreadable: try the next one.
    }
  }
  return newest ?? parseCodexRollout("");
}

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** The Keychain item Claude Code keeps its login in on macOS. */
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

const COULD_NOT_REFRESH =
  "Could not refresh Claude plan usage. Open /usage in Claude Code to refresh its local report.";
const RENEW_LOGIN =
  "Claude Code's login on this machine has expired, so plan usage cannot be refreshed. It renews the next time Claude Code runs.";

const REFRESH_FAILURE_TEXT: Record<RefreshFailureReason, string> = {
  account_changed:
    "The provider account changed. Refresh usage before trying again.",
  not_signed_in:
    "Claude Code is not signed in with a subscription on this machine.",
  login_expired: RENEW_LOGIN,
  login_rejected: RENEW_LOGIN,
  request_failed: COULD_NOT_REFRESH,
  http_error: COULD_NOT_REFRESH,
  no_usage_reported: COULD_NOT_REFRESH,
  unexpected: COULD_NOT_REFRESH,
};

class RefreshFailure extends Error {
  constructor(
    readonly reason: RefreshFailureReason,
    readonly detail?: string
  ) {
    super(reason);
  }
}

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RENEW_LOGIN =
  "Codex's login on this machine has expired, so plan usage cannot be refreshed. It renews the next time Codex runs.";
const CODEX_COULD_NOT_REFRESH =
  "Could not refresh Codex plan usage; showing the last report Codex left on this machine.";

function codexTokenExpired(token: string, now: Date): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = object(
      JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"))
    );
    const exp = finiteNumber(payload?.exp);
    return exp !== null && exp * 1_000 <= now.valueOf();
  } catch {
    return false;
  }
}

function parseCodexLive(value: unknown, now: Date): ProviderPlan {
  const root = object(value);
  const rateLimit = object(root?.rate_limit);
  const windows: PlanWindow[] = [];
  for (const [id, fallback] of [
    ["primary", "Primary limit"],
    ["secondary", "Secondary limit"],
  ] as const) {
    const entry = object(rateLimit?.[`${id}_window`]);
    const seconds = finiteNumber(entry?.limit_window_seconds);
    const item = window(
      id,
      durationLabel(seconds === null ? null : seconds / 60, fallback),
      entry?.used_percent,
      entry?.reset_at
    );
    if (item) windows.push(item);
  }
  return {
    engine: "codex",
    plan: planName(root?.plan_type),
    observedAt: now.toISOString(),
    source: "live",
    windows,
    ...codexCredits(root?.credits),
    ...codexLimitResets(root?.rate_limit_reset_credits),
    ...(typeof rateLimit?.limit_reached === "boolean" ||
    typeof object(root?.spend_control)?.reached === "boolean"
      ? {
          limitReached:
            rateLimit?.limit_reached === true ||
            object(root?.spend_control)?.reached === true,
        }
      : {}),
  };
}

const CODEX_RESETS_URL =
  "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

type CodexLogin = { token: string; accountId: string | null };

/** Codex's ChatGPT login as `auth.json` holds it; null on an API key or none. */
async function readCodexLogin(
  options: ProviderPlanOptions,
  env: NodeJS.ProcessEnv,
  homeDir: string
): Promise<CodexLogin | null> {
  const read = options.read ?? ((file: string) => readFile(file, "utf8"));
  try {
    const auth = object(
      JSON.parse(
        await read(
          path.join(
            env.CODEX_HOME?.trim() || path.join(homeDir, ".codex"),
            "auth.json"
          )
        )
      )
    );
    const tokens = object(auth?.tokens);
    const token = text(tokens?.access_token);
    return token ? { token, accountId: text(tokens?.account_id) } : null;
  } catch {
    // Codex may be using an API key or may not be signed in here.
    return null;
  }
}

function codexHeaders(login: CodexLogin): Record<string, string> {
  return {
    Authorization: `Bearer ${login.token}`,
    ...(login.accountId ? { "ChatGPT-Account-Id": login.accountId } : {}),
  };
}

/** A fetch against ChatGPT's backend, its failures named for the user. */
async function fetchCodex(
  options: ProviderPlanOptions,
  login: CodexLogin,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  let response: Response;
  try {
    response = await (options.fetchUsage ?? fetch)(url, {
      ...init,
      headers: { ...codexHeaders(login), ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
    });
  } catch (error) {
    throw new RefreshFailure(
      "request_failed",
      error instanceof Error ? error.name : undefined
    );
  }
  if (!response.ok) {
    throw new RefreshFailure(
      response.status === 401 || response.status === 403
        ? "login_rejected"
        : "http_error",
      String(response.status)
    );
  }
  return response;
}

/**
 * The account's limit resets as the list endpoint gives them: each one
 * still available, oldest first, with when it lapses.
 */
export function parseCodexResets(value: unknown): PlanLimitResets | null {
  const root = object(value);
  const available = finiteNumber(root?.available_count);
  if (available === null) return null;
  const items = (Array.isArray(root?.credits) ? root.credits : [])
    .map((entry) => object(entry))
    .filter(
      (credit): credit is JsonObject =>
        !!credit &&
        (credit.status === undefined || credit.status === "available")
    )
    .map((credit) => ({
      id: text(credit.id) ?? "",
      title: text(credit.title) ?? "Reset",
      grantedAt: text(credit.granted_at),
      expiresAt: text(credit.expires_at),
    }))
    .filter((item) => item.id)
    .sort(
      (a, b) =>
        (a.expiresAt ? Date.parse(a.expiresAt) : Infinity) -
        (b.expiresAt ? Date.parse(b.expiresAt) : Infinity)
    );
  return {
    available,
    applicable: finiteNumber(root?.applicable_available_count) ?? 0,
    oldestExpiresAt: items[0]?.expiresAt ?? null,
    ...(items.length ? { items } : {}),
  };
}

async function loadCodexLivePlan(
  options: ProviderPlanOptions,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  now: Date,
  loginOverride?: CodexLogin | null
): Promise<ProviderPlan> {
  const fallback = () =>
    options.liveOnly
      ? Promise.resolve(parseCodexRollout(""))
      : loadCodexPlan(options, env, homeDir);
  const login =
    loginOverride === undefined
      ? await readCodexLogin(options, env, homeDir)
      : loginOverride;
  if (!login) return fallback();
  try {
    if (codexTokenExpired(login.token, now))
      throw new RefreshFailure("login_expired");
    // The resets list is extra detail: a failure there leaves the usage
    // report's own count in place.
    const [usage, resets] = await Promise.all([
      fetchCodex(options, login, CODEX_USAGE_URL).then((r) => r.json()),
      fetchCodex(options, login, CODEX_RESETS_URL)
        .then((r) => r.json())
        .then(parseCodexResets)
        .catch(() => null),
    ]);
    const live = parseCodexLive(usage, now);
    if (!live.windows.length) throw new RefreshFailure("no_usage_reported");
    return resets ? { ...live, limitResets: resets } : live;
  } catch (error) {
    const failure =
      error instanceof RefreshFailure
        ? error
        : new RefreshFailure("unexpected");
    options.log?.warn(
      {
        reason: failure.reason,
        ...(failure.detail ? { detail: failure.detail } : {}),
      },
      "could not refresh Codex plan usage"
    );
    return {
      ...(await fallback()),
      unavailableReason:
        failure.reason === "login_expired" ||
        failure.reason === "login_rejected"
          ? CODEX_RENEW_LOGIN
          : options.liveOnly
            ? failure.reason === "no_usage_reported"
              ? NO_CODEX_REPORT
              : "Could not refresh Codex plan usage. Try again."
            : CODEX_COULD_NOT_REFRESH,
    };
  }
}

const CODEX_RESET_FAILURE_TEXT: Record<RefreshFailureReason, string> = {
  account_changed:
    "The Codex account changed. Refresh usage before trying again.",
  not_signed_in:
    "Codex is not signed in with a ChatGPT plan on this machine, so no reset can be used.",
  login_expired: CODEX_RENEW_LOGIN,
  login_rejected: CODEX_RENEW_LOGIN,
  // A request that was sent may have been honoured before its answer was
  // lost, so none of these may claim the credit is intact.
  request_failed:
    "ChatGPT did not answer the reset request, so whether a reset was spent is unknown. Check the plan limits before trying again.",
  http_error:
    "ChatGPT refused the reset request, so whether a reset was spent is unknown. Check the plan limits before trying again.",
  no_usage_reported:
    "ChatGPT's answer to the reset request could not be read. Check the plan limits before trying again.",
  unexpected:
    "The reset request failed before an answer came. Check the plan limits before trying again.",
};

/**
 * Spend one of the account's Codex limit resets. ChatGPT picks the oldest
 * available credit itself and keeps it when there is nothing to reset. The
 * redeem id makes a repeated call for the same click a no-op, never a
 * second spend. Called only for an explicit UI or authenticated agent action.
 */
export async function consumeCodexLimitReset(
  options: ProviderPlanOptions & {
    requestId?: string;
    account?: { handle: string; secret: string };
  } = {}
): Promise<CodexResetOutcome> {
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const login = await readCodexLogin(options, env, homeDir);
  if (options.account) {
    const actual = login && codexAccountHandle(login, options.account.secret);
    const expected = options.account.handle;
    if (
      !actual ||
      actual.length !== expected.length ||
      !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
    ) {
      throw new CodexResetError(
        "account_changed",
        CODEX_RESET_FAILURE_TEXT.account_changed
      );
    }
  }
  if (!login) {
    throw new CodexResetError(
      "not_signed_in",
      CODEX_RESET_FAILURE_TEXT.not_signed_in
    );
  }
  try {
    if (codexTokenExpired(login.token, now))
      throw new RefreshFailure("login_expired");
    const response = await fetchCodex(
      options,
      login,
      `${CODEX_RESETS_URL}/consume`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          redeem_request_id: options.requestId ?? randomUUID(),
        }),
      }
    );
    const root = object(await response.json());
    const code = text(root?.code);
    if (!code) throw new RefreshFailure("no_usage_reported");
    const credit = object(root?.credit);
    return {
      code,
      windowsReset: finiteNumber(root?.windows_reset) ?? 0,
      credit:
        credit && text(credit.id)
          ? {
              id: text(credit.id)!,
              title: text(credit.title) ?? "Reset",
              expiresAt: text(credit.expires_at),
            }
          : null,
    };
  } catch (error) {
    const failure =
      error instanceof RefreshFailure
        ? error
        : new RefreshFailure("unexpected");
    options.log?.warn(
      {
        reason: failure.reason,
        ...(failure.detail ? { detail: failure.detail } : {}),
      },
      "could not use a Codex limit reset"
    );
    throw new CodexResetError(
      failure.reason,
      CODEX_RESET_FAILURE_TEXT[failure.reason]
    );
  }
}

function readMacKeychain(): Promise<string> {
  // Match Claude's service in the accessible Keychain. Bun can report the
  // username as "unknown", which would incorrectly exclude a saved login.
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-w"],
      { env: childProcessEnv(), timeout: 5_000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) reject(new Error("keychain read failed"));
        else resolve(stdout);
      }
    );
  });
}

async function readClaudeLogin(
  options: ProviderPlanOptions,
  read: (file: string) => Promise<string>,
  homeDir: string,
  env: NodeJS.ProcessEnv
): Promise<{ token: string; expiresAt: number | null }> {
  const sources: (() => Promise<string>)[] = [
    () =>
      read(
        path.join(
          env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, ".claude"),
          ".credentials.json"
        )
      ),
  ];
  // Under an injected `read` (tests) the real Keychain is never reached.
  const readKeychain =
    options.readKeychain ?? (options.read ? undefined : readMacKeychain);
  if ((options.platform ?? process.platform) === "darwin" && readKeychain) {
    sources.push(readKeychain);
  }
  for (const source of sources) {
    try {
      const oauth = object(object(JSON.parse(await source()))?.claudeAiOauth);
      const token = text(oauth?.accessToken);
      if (!token) continue;
      return { token, expiresAt: finiteNumber(oauth?.expiresAt) };
    } catch {
      // Absent or unreadable: try the next place the login can live.
    }
  }
  throw new RefreshFailure("not_signed_in");
}

/** `.claude.json` sits in the home directory itself, or in CLAUDE_CONFIG_DIR. */
export function claudeConfigPath(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return path.join(env.CLAUDE_CONFIG_DIR?.trim() || homeDir, ".claude.json");
}

async function loadClaudePlan(
  options: ProviderPlanOptions,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  now: Date
): Promise<ProviderPlan> {
  const read = options.read ?? ((file: string) => readFile(file, "utf8"));
  let claude: ProviderPlan;
  try {
    claude = parseClaudeCache(
      options.liveOnly ? "" : await read(claudeConfigPath(homeDir, env))
    );
  } catch {
    claude = parseClaudeCache("");
  }
  // A cache under a minute old is fresh enough; otherwise ask Anthropic.
  if (now.valueOf() - observationTime(claude.observedAt) <= 60_000) {
    return claude;
  }
  try {
    const login = await readClaudeLogin(options, read, homeDir, env);
    if (login.expiresAt !== null && login.expiresAt <= now.valueOf()) {
      throw new RefreshFailure("login_expired");
    }
    let response: Response;
    try {
      response = await (options.fetchUsage ?? fetch)(CLAUDE_USAGE_URL, {
        headers: {
          Authorization: `Bearer ${login.token}`,
          "anthropic-beta": "oauth-2025-04-20",
        },
        signal: AbortSignal.timeout(5_000),
        redirect: "error",
      });
    } catch (error) {
      throw new RefreshFailure(
        "request_failed",
        error instanceof Error ? error.name : undefined
      );
    }
    if (!response.ok) {
      throw new RefreshFailure(
        response.status === 401 || response.status === 403
          ? "login_rejected"
          : "http_error",
        String(response.status)
      );
    }
    const live = parseClaudeUtilization(
      await response.json(),
      now.toISOString()
    );
    if (!live.windows.length && !live.spend) {
      throw new RefreshFailure("no_usage_reported");
    }
    if (options.liveOnly) {
      const current = await readClaudeLogin(options, read, homeDir, env).catch(
        () => null
      );
      if (login.token !== current?.token)
        throw new RefreshFailure("account_changed");
    }
    return live;
  } catch (error) {
    const failure =
      error instanceof RefreshFailure
        ? error
        : new RefreshFailure("unexpected");
    options.log?.warn(
      {
        reason: failure.reason,
        ...(failure.detail ? { detail: failure.detail } : {}),
      },
      "could not refresh Claude plan usage"
    );
    return {
      ...claude,
      unavailableReason:
        options.liveOnly && failure.reason === "no_usage_reported"
          ? NO_CLAUDE_REPORT
          : REFRESH_FAILURE_TEXT[failure.reason],
    };
  }
}

function codexAccountHandle(login: CodexLogin, secret: string): string {
  return createHmac("sha256", secret)
    .update(JSON.stringify([login.accountId, login.token]))
    .digest("base64url");
}

export async function loadWorkloadProviderPlans(
  secret: string,
  options: ProviderPlanOptions = {}
): Promise<ProviderPlansResponse & { codexResetAccount?: string }> {
  const scoped = { ...options, liveOnly: true };
  const now = scoped.now ?? new Date();
  const env = scoped.env ?? process.env;
  const home = scoped.homeDir ?? os.homedir();
  const login = await readCodexLogin(scoped, env, home);
  const [claude, codex] = await Promise.all([
    loadClaudePlan(scoped, env, home, now),
    loadCodexLivePlan(scoped, env, home, now, login),
  ]);
  const current = await readCodexLogin(scoped, env, home);
  if (
    login?.token !== current?.token ||
    login?.accountId !== current?.accountId
  ) {
    return {
      checkedAt: now.toISOString(),
      providers: [
        claude,
        {
          ...parseCodexRollout(""),
          unavailableReason: CODEX_RESET_FAILURE_TEXT.account_changed,
        },
      ],
    };
  }
  return {
    checkedAt: now.toISOString(),
    providers: [claude, codex],
    ...(login && codex.source === "live" && codex.limitResets
      ? { codexResetAccount: codexAccountHandle(login, secret) }
      : {}),
  };
}

export async function loadProviderPlans(
  options: ProviderPlanOptions = {}
): Promise<ProviderPlansResponse> {
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const budgetMs = options.antigravityBudgetMs ?? DEFAULT_ANTIGRAVITY_BUDGET_MS;
  const agyPromise = loadAntigravityOutcome(options, env, homeDir, now);
  void agyPromise.catch(() => {});
  const [claude, codex, agyResult] = await Promise.all([
    loadClaudePlan(options, env, homeDir, now),
    loadCodexLivePlan(options, env, homeDir, now),
    raceWithBudget(agyPromise, budgetMs, () => ({
      plan: antigravityUnavailable(ANTIGRAVITY_REFRESH_FAILED),
      clearPrevious: false,
      ok: false,
    })),
  ]);
  return {
    checkedAt: now.toISOString(),
    providers: [claude, codex, agyResult.value.plan],
  };
}

/** A forced refresh still reuses a report this young: a guard on the provider. */
const FORCE_REFRESH_FLOOR_MS = 5_000;

export type ProviderPlansRequest = {
  force?: boolean;
  /**
   * Explicitly ask to refresh Antigravity inside its 15-minute cache TTL
   * (still rate-limited by `antigravityForceFloorMs`, default 60s).
   * Only set by explicit UI Refresh requests (`GET /api/v1/usage/plans?force=1`),
   * never by `get_usage`, usage watches, or Codex reset refreshes.
   */
  refreshAntigravity?: boolean;
};

/**
 * Cached for a minute (and Antigravity independently for 15 minutes); `force`
 * asks Claude/Codex again unless the last answer is only seconds old, while
 * `refreshAntigravity` allows an explicit user refresh of Antigravity once per
 * minute. A failed refresh keeps the last good windows for that engine and adds
 * the reason.
 */
export type ProviderPlansReporter = ((
  request?: ProviderPlansRequest
) => Promise<ProviderPlansResponse>) & {
  /** Forget the cached Claude/Codex report, so the next ask reads them again. */
  invalidate: () => void;
  /**
   * Called with every report a load puts in the cache, whoever asked for it
   * (UI, get_usage, usage watches, or a background Antigravity completion).
   * Returns an unsubscribe. A listener that throws or rejects never affects the
   * caller's report.
   */
  onReport: (
    listener: (report: ProviderPlansResponse) => unknown
  ) => () => void;
  /** Cached Antigravity statusline within TTL, if available, for auth-status callers. */
  antigravityStatus: () => AntigravityStatusLine | null;
  /** Clear Antigravity's cached report/status (e.g. after completing sign-in). */
  invalidateAntigravity: () => void;
};

type AntigravityCacheEntry = {
  attemptedAt: number;
  plan: ProviderPlan;
  lastGood: ProviderPlan | null;
};

export function createProviderPlansReporter(
  options: Omit<ProviderPlanOptions, "now"> = {},
  cacheMs = 60_000
): ProviderPlansReporter {
  const agyCacheMs =
    options.antigravityCacheMs ??
    (cacheMs === 0 ? 0 : DEFAULT_ANTIGRAVITY_CACHE_MS);
  const agyForceFloorMs =
    options.antigravityForceFloorMs ??
    (cacheMs === 0 ? 0 : DEFAULT_ANTIGRAVITY_FORCE_FLOOR_MS);
  const agyBudgetMs =
    options.antigravityBudgetMs ?? DEFAULT_ANTIGRAVITY_BUDGET_MS;
  const agyForceBudgetMs =
    options.antigravityForceBudgetMs ??
    options.antigravityBudgetMs ??
    DEFAULT_ANTIGRAVITY_FORCE_BUDGET_MS;

  let cached: { loadedAt: number; report: ProviderPlansResponse } | null = null;
  let pending: Promise<ProviderPlansResponse> | null = null;
  // Bumped by invalidate(): a load begun before it may still finish, but it
  // may neither be joined nor fill the cache, so a read after a reset never
  // sees the windows as they were before it.
  let generation = 0;

  let agyGeneration = 0;
  let agyCache: AntigravityCacheEntry | null = null;
  let agyLastStatus: {
    status: AntigravityStatusLine;
    observedAt: number;
  } | null = null;
  let agyPending: Promise<ProviderPlan> | null = null;
  let agyPendingTimedOut = false;
  let agyNotifyOnSettle = false;

  const listeners = new Set<(report: ProviderPlansResponse) => unknown>();
  const notifyListeners = (report: ProviderPlansResponse) => {
    for (const listener of listeners) {
      try {
        void Promise.resolve(listener(report)).catch((err: unknown) =>
          options.log?.warn({ err }, "usage report listener failed")
        );
      } catch (err) {
        options.log?.warn({ err }, "usage report listener failed");
      }
    }
  };

  const startAgyProbe = (notifyOnSettle: boolean): Promise<ProviderPlan> => {
    if (notifyOnSettle) agyNotifyOnSettle = true;
    if (agyPending) return agyPending;
    agyPendingTimedOut = false;
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? os.homedir();
    const startedAgy = agyGeneration;
    const probe = loadAntigravityOutcome(options, env, homeDir, new Date())
      .then((outcome) => {
        if (startedAgy !== agyGeneration) return outcome.plan;
        const finishedAt = Date.now();
        if (outcome.status) {
          agyLastStatus = { status: outcome.status, observedAt: finishedAt };
        } else if (outcome.clearPrevious) {
          agyLastStatus = null;
        }
        const resolved = mergePreviousPlan(
          agyCache?.lastGood ?? agyCache?.plan,
          outcome.plan,
          outcome.clearPrevious
        );
        const nextLastGood = outcome.clearPrevious
          ? null
          : outcome.ok && outcome.plan.windows.length > 0
            ? outcome.plan
            : (agyCache?.lastGood ?? null);
        agyCache = {
          attemptedAt: finishedAt,
          plan: resolved,
          lastGood: nextLastGood,
        };
        if (agyNotifyOnSettle && cached) {
          const updated: ProviderPlansResponse = {
            checkedAt: new Date().toISOString(),
            providers: cached.report.providers.map((p) =>
              p.engine === "antigravity" ? resolved : p
            ),
          };
          cached = { loadedAt: cached.loadedAt, report: updated };
          notifyListeners(updated);
          if (options.onBackgroundReport) {
            try {
              void Promise.resolve(options.onBackgroundReport(updated)).catch(
                (err: unknown) =>
                  options.log?.warn(
                    { err },
                    "background usage report callback failed"
                  )
              );
            } catch (err) {
              options.log?.warn(
                { err },
                "background usage report callback failed"
              );
            }
          }
        }
        return resolved;
      })
      .finally(() => {
        if (agyPending === probe) {
          agyPending = null;
          agyPendingTimedOut = false;
          agyNotifyOnSettle = false;
        }
      });
    void probe.catch(() => {});
    agyPending = probe;
    return probe;
  };

  const resolveAntigravityForReporter = async (
    request: ProviderPlansRequest
  ): Promise<ProviderPlan> => {
    const startedAgy = agyGeneration;
    try {
      if (!(await isAntigravityEnabled(options))) {
        agyCache = null;
        agyLastStatus = null;
        return antigravityUnavailable(ANTIGRAVITY_NOT_ENABLED);
      }
    } catch (error) {
      options.log?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "could not check whether Antigravity is enabled"
      );
      return mergePreviousPlan(
        agyCache?.lastGood ?? agyCache?.plan,
        antigravityUnavailable(ANTIGRAVITY_REFRESH_FAILED),
        false
      );
    }

    if (options.antigravityBin === null) {
      agyCache = null;
      agyLastStatus = null;
      return antigravityUnavailable(ANTIGRAVITY_NOT_INSTALLED);
    }

    const now = Date.now();
    const explicitForce = request.refreshAntigravity === true;

    if (!explicitForce && agyCache && agyCacheMs > 0) {
      if (now - agyCache.attemptedAt < agyCacheMs) {
        return agyCache.plan;
      }
      // Cache is older than TTL: serve the last good value immediately with its
      // age and refresh Antigravity asynchronously in the background.
      startAgyProbe(true);
      return agyCache.lastGood ?? agyCache.plan;
    }

    if (
      explicitForce &&
      agyCache &&
      now - agyCache.attemptedAt < agyForceFloorMs
    ) {
      return agyCache.plan;
    }

    const fallbackPlan = (stillChecking: boolean): ProviderPlan => {
      const prior = agyCache?.lastGood ?? agyCache?.plan;
      if (!prior && stillChecking) {
        return {
          engine: "antigravity",
          plan: null,
          observedAt: null,
          windows: [],
          checking: true,
          unavailableReason: ANTIGRAVITY_CHECKING,
        };
      }
      return mergePreviousPlan(
        prior,
        antigravityUnavailable(ANTIGRAVITY_REFRESH_FAILED),
        false
      );
    };

    if (!explicitForce && agyPending && agyPendingTimedOut) {
      return fallbackPlan(true);
    }

    const probe = startAgyProbe(agyCacheMs > 0 || explicitForce);
    const budgetMs = explicitForce ? agyForceBudgetMs : agyBudgetMs;
    const raced = await raceWithBudget(probe, budgetMs, () =>
      fallbackPlan(true)
    );
    if (raced.timedOut && startedAgy === agyGeneration) {
      agyPendingTimedOut = true;
      agyNotifyOnSettle = true;
    }
    return raced.value;
  };

  const report = async (request: ProviderPlansRequest = {}) => {
    const now = Date.now();
    if (
      cached &&
      now - cached.loadedAt < (request.force ? FORCE_REFRESH_FLOOR_MS : cacheMs)
    ) {
      return cached.report;
    }
    if (pending) return pending;
    const started = generation;
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? os.homedir();
    const nowDate = new Date();
    const load = Promise.all([
      loadClaudePlan(options, env, homeDir, nowDate),
      loadCodexLivePlan(options, env, homeDir, nowDate),
      resolveAntigravityForReporter(request),
    ])
      .then(([claude, codex, antigravity]) => {
        const resolvedAntigravity =
          antigravity.checking && agyCache ? agyCache.plan : antigravity;
        const result: ProviderPlansResponse = {
          checkedAt: nowDate.toISOString(),
          providers: [claude, codex, resolvedAntigravity],
        };
        if (started !== generation) return result;
        result.providers = result.providers.map((plan) => {
          if (plan.engine === "antigravity") return plan;
          const previous = cached?.report.providers.find(
            (candidate) => candidate.engine === plan.engine
          );
          return mergePreviousPlan(previous, plan, false);
        });
        cached = { loadedAt: Date.now(), report: result };
        notifyListeners(result);
        return result;
      })
      .finally(() => {
        if (pending === load) pending = null;
      });
    pending = load;
    return load;
  };
  return Object.assign(report, {
    invalidate: () => {
      generation += 1;
      cached = null;
      pending = null;
    },
    onReport: (listener: (report: ProviderPlansResponse) => unknown) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    antigravityStatus: () => {
      if (!agyLastStatus) return null;
      if (agyCacheMs > 0 && Date.now() - agyLastStatus.observedAt >= agyCacheMs)
        return null;
      return agyLastStatus.status;
    },
    invalidateAntigravity: () => {
      agyGeneration += 1;
      generation += 1;
      pending = null;
      agyPending = null;
      agyPendingTimedOut = false;
      agyNotifyOnSettle = false;
      agyCache = null;
      agyLastStatus = null;
      cached = null;
    },
  });
}
