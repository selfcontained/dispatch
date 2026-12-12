import { randomUUID } from "node:crypto";
import {
  CODEX_AUTO_RESET_LEAD_TIME_MINUTES,
  type CodexAutoResetLastAttempt,
  type CodexAutoResetSettings,
  type ProviderPlan,
  type ProviderPlansResponse,
} from "@dispatch/shared";
import type { Pool } from "pg";

import { getSetting, setSetting } from "../db/settings.js";
import type { RedeemCodexReset } from "./codex-reset.js";

export const CODEX_AUTO_RESET_SETTING_KEY = "codex_auto_reset_v1";
export const CODEX_AUTO_RESET_LEAD_TIME_MS =
  CODEX_AUTO_RESET_LEAD_TIME_MINUTES * 60_000;
export const CODEX_AUTO_RESET_POLL_MS = 15 * 60_000;
export const CODEX_AUTO_RESET_RETRY_MS = 5 * 60_000;
export const CODEX_AUTO_RESET_IN_PROGRESS_RETRY_MS = 60_000;
export const CODEX_AUTO_RESET_FRESH_MAX_AGE_MS = 2 * 60_000;
const ATTEMPT_RETENTION_AFTER_EXPIRY_MS = 24 * 60 * 60_000;
const BARE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

type StoredAttempt = {
  requestId: string;
  expiresAt: string;
  status: "pending" | "applied" | "uncertain" | "no_credit";
  at: string;
};

type StoredRunnerState = {
  enabled: boolean;
  lastAttempt: CodexAutoResetLastAttempt | null;
  attempts: Record<string, StoredAttempt>;
};

type StoredAutoResetMap = Record<string, StoredRunnerState>;

export type ExpiringResetCandidate = {
  key: string;
  creditId: string | null;
  creditTitle: string | null;
  expiresAt: string;
  expiresMs: number;
};

export type RunnerUsageAccess = {
  providerPlans: ((request?: {
    force?: boolean;
    refreshAntigravity?: boolean;
  }) => Promise<ProviderPlansResponse>) & {
    invalidate?: () => void;
  };
  redeemCodexReset: RedeemCodexReset;
};

export type CodexAutoResetDeps = {
  pool: Pick<Pool, "query">;
  usageForRunner: (runnerId: string) => RunnerUsageAccess;
  onChanged?: (runnerId: string) => void;
  warn?: (err: unknown, message?: string) => void;
  now?: () => number;
  leadTimeMs?: number;
  pollMs?: number;
  retryMs?: number;
  inProgressRetryMs?: number;
  freshObservationMaxAgeMs?: number;
};

function parseValidExpiry(expiresAt: string | null | undefined): number | null {
  if (!expiresAt) return null;
  const trimmed = expiresAt.trim();
  if (!trimmed || BARE_DATE_PATTERN.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function isFreshLiveCodexPlan(
  plan: ProviderPlan | undefined,
  now: number,
  maxAgeMs: number
): boolean {
  if (!plan || plan.engine !== "codex") return false;
  if (plan.unavailableReason || plan.checking) return false;
  if (plan.source !== "live") return false;
  if (!plan.observedAt) return false;
  const observedMs = Date.parse(plan.observedAt);
  if (!Number.isFinite(observedMs)) return false;
  return now - observedMs <= maxAgeMs;
}

/**
 * Finds the oldest available Codex reset credit with a concrete future expiry.
 * Returns null if there are no available credits or none have a dated expiry.
 */
export function findNextExpiringReset(
  plan: ProviderPlan | undefined,
  now: number = Date.now()
): ExpiringResetCandidate | null {
  const resets = plan?.limitResets;
  if (!resets || resets.available <= 0) return null;

  if (resets.items && resets.items.length > 0) {
    const dated = resets.items
      .map<ExpiringResetCandidate | null>((item) => {
        const expiresMs = parseValidExpiry(item.expiresAt);
        return expiresMs !== null && expiresMs > now
          ? {
              key: item.id,
              creditId: item.id,
              creditTitle: item.title,
              expiresAt: item.expiresAt!,
              expiresMs,
            }
          : null;
      })
      .filter((entry): entry is ExpiringResetCandidate => entry !== null)
      .sort((a, b) => a.expiresMs - b.expiresMs);
    if (dated.length > 0) return dated[0]!;
  }

  const oldestMs = parseValidExpiry(resets.oldestExpiresAt);
  if (oldestMs !== null && oldestMs > now) {
    return {
      key: `expires:${resets.oldestExpiresAt!}`,
      creditId: null,
      creditTitle: null,
      expiresAt: resets.oldestExpiresAt!,
      expiresMs: oldestMs,
    };
  }

  return null;
}

function emptyRunnerState(): StoredRunnerState {
  return { enabled: false, lastAttempt: null, attempts: {} };
}

function parseStoredMap(raw: string | null): StoredAutoResetMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: StoredAutoResetMap = {};
    for (const [runnerId, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const obj = value as Record<string, unknown>;
      const attempts: Record<string, StoredAttempt> = {};
      if (
        obj.attempts &&
        typeof obj.attempts === "object" &&
        !Array.isArray(obj.attempts)
      ) {
        for (const [k, v] of Object.entries(obj.attempts)) {
          if (!v || typeof v !== "object" || Array.isArray(v)) continue;
          const entry = v as Record<string, unknown>;
          if (
            typeof entry.requestId === "string" &&
            typeof entry.expiresAt === "string" &&
            typeof entry.at === "string" &&
            (entry.status === "pending" ||
              entry.status === "applied" ||
              entry.status === "uncertain" ||
              entry.status === "no_credit")
          ) {
            attempts[k] = {
              requestId: entry.requestId,
              expiresAt: entry.expiresAt,
              status: entry.status,
              at: entry.at,
            };
          }
        }
      }
      const lastAttempt = parseLastAttempt(obj.lastAttempt);
      result[runnerId] = {
        enabled: obj.enabled === true,
        lastAttempt,
        attempts,
      };
    }
    return result;
  } catch {
    return {};
  }
}

function parseLastAttempt(value: unknown): CodexAutoResetLastAttempt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.at !== "string" ||
    (obj.status !== "applied" &&
      obj.status !== "nothing_to_reset" &&
      obj.status !== "no_credit" &&
      obj.status !== "error")
  ) {
    return null;
  }
  return {
    at: obj.at,
    status: obj.status,
    ...(typeof obj.windowsReset === "number"
      ? { windowsReset: obj.windowsReset }
      : {}),
    ...(typeof obj.creditId === "string" || obj.creditId === null
      ? { creditId: obj.creditId }
      : {}),
    ...(typeof obj.creditTitle === "string" || obj.creditTitle === null
      ? { creditTitle: obj.creditTitle }
      : {}),
    ...(typeof obj.error === "string" || obj.error === null
      ? { error: obj.error }
      : {}),
  };
}

function pruneOldAttempts(state: StoredRunnerState, now: number): void {
  for (const [key, attempt] of Object.entries(state.attempts)) {
    const expiresMs = Date.parse(attempt.expiresAt);
    if (
      Number.isFinite(expiresMs) &&
      expiresMs + ATTEMPT_RETENTION_AFTER_EXPIRY_MS < now
    ) {
      delete state.attempts[key];
    }
  }
}

/**
 * Automatically redeems an expiring Codex limit reset credit before it lapses
 * when the user opts in for a runner.
 *
 * Safety properties:
 * - Off by default per runner.
 * - Always refreshes live usage (`force: true`) immediately before redeeming so
 *   stale cached reports never trigger a spend.
 * - Persists a per-credit idempotency UUID before calling `redeemCodexReset`
 *   so crashes, restarts, or uncertain failures never double-spend.
 * - `nothing_to_reset` and definitive non-spend auth errors keep the credit and
 *   back off before re-checking until expiry.
 */
export class CodexAutoResetService {
  private readonly now: () => number;
  private readonly leadTimeMs: number;
  private readonly pollMs: number;
  private readonly retryMs: number;
  private readonly inProgressRetryMs: number;
  private readonly freshObservationMaxAgeMs: number;
  private readonly warn: (err: unknown, message?: string) => void;

  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private enabledRunners = new Set<string>();
  private knownTriggerAt = new Map<string, number>();
  private retryAfter = new Map<string, number>();
  private inFlightRunners = new Set<string>();
  private activeChecks = new Set<Promise<void>>();

  constructor(private readonly deps: CodexAutoResetDeps) {
    this.now = deps.now ?? Date.now;
    this.leadTimeMs = deps.leadTimeMs ?? CODEX_AUTO_RESET_LEAD_TIME_MS;
    this.pollMs = deps.pollMs ?? CODEX_AUTO_RESET_POLL_MS;
    this.retryMs = deps.retryMs ?? CODEX_AUTO_RESET_RETRY_MS;
    this.inProgressRetryMs =
      deps.inProgressRetryMs ?? CODEX_AUTO_RESET_IN_PROGRESS_RETRY_MS;
    this.freshObservationMaxAgeMs =
      deps.freshObservationMaxAgeMs ?? CODEX_AUTO_RESET_FRESH_MAX_AGE_MS;
    this.warn = deps.warn ?? (() => undefined);
  }

  private async readMap(): Promise<StoredAutoResetMap> {
    const raw = await getSetting(
      this.deps.pool as Pool,
      CODEX_AUTO_RESET_SETTING_KEY
    );
    const map = parseStoredMap(raw);
    this.syncEnabledCache(map);
    return map;
  }

  private syncEnabledCache(map: StoredAutoResetMap): void {
    const next = new Set<string>();
    for (const [runnerId, state] of Object.entries(map)) {
      if (state.enabled) next.add(runnerId);
    }
    this.enabledRunners = next;
  }

  private mutateMap<T>(updater: (map: StoredAutoResetMap) => T): Promise<T> {
    let result!: T;
    const run = this.writeChain.then(async () => {
      const map = await this.readMap();
      result = updater(map);
      await setSetting(
        this.deps.pool as Pool,
        CODEX_AUTO_RESET_SETTING_KEY,
        JSON.stringify(map)
      );
      this.syncEnabledCache(map);
    });
    this.writeChain = run.catch(() => undefined);
    return run.then(() => result);
  }

  private toPublicSettings(
    state: StoredRunnerState | undefined
  ): CodexAutoResetSettings {
    return {
      enabled: state?.enabled === true,
      leadTimeMinutes: Math.round(this.leadTimeMs / 60_000),
      lastAttempt: state?.lastAttempt ?? null,
    };
  }

  async getSettings(runnerId: string): Promise<CodexAutoResetSettings> {
    const map = await this.readMap();
    return this.toPublicSettings(map[runnerId]);
  }

  async setEnabled(
    runnerId: string,
    enabled: boolean
  ): Promise<CodexAutoResetSettings> {
    const settings = await this.mutateMap((map) => {
      const current = map[runnerId] ?? emptyRunnerState();
      current.enabled = enabled;
      map[runnerId] = current;
      return this.toPublicSettings(current);
    });
    if (enabled) {
      this.retryAfter.delete(runnerId);
    } else {
      this.knownTriggerAt.delete(runnerId);
      this.retryAfter.delete(runnerId);
    }
    this.deps.onChanged?.(runnerId);
    this.scheduleNext();
    if (enabled && !this.disposed) {
      this.track(this.checkRunner(runnerId));
    }
    return settings;
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    await this.readMap();
    this.scheduleNext();
    if (this.enabledRunners.size > 0) {
      this.track(this.tick());
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.activeChecks, this.writeChain]);
  }

  /**
   * Called whenever a runner produces a provider usage report.
   * Updates the scheduled wake-up time and triggers immediately if a reset is
   * already inside the lead-time window.
   */
  observeReport(runnerId: string, report: ProviderPlansResponse): void {
    if (this.disposed || !this.enabledRunners.has(runnerId)) return;
    const codex = report.providers.find((plan) => plan.engine === "codex");
    const now = this.now();
    const candidate = findNextExpiringReset(codex, now);
    if (!candidate) {
      this.knownTriggerAt.delete(runnerId);
      this.scheduleNext();
      return;
    }
    const triggerAt = candidate.expiresMs - this.leadTimeMs;
    this.knownTriggerAt.set(runnerId, triggerAt);
    if (now >= triggerAt && now < candidate.expiresMs) {
      const backoffUntil = this.retryAfter.get(runnerId) ?? 0;
      if (now >= backoffUntil && !this.inFlightRunners.has(runnerId)) {
        this.track(this.checkRunner(runnerId));
      }
    }
    this.scheduleNext();
  }

  async tick(): Promise<void> {
    if (this.disposed) return;
    const map = await this.readMap();
    const runners = Object.entries(map)
      .filter(([, state]) => state.enabled)
      .map(([runnerId]) => runnerId);
    for (const runnerId of runners) {
      if (this.disposed) break;
      await this.checkRunner(runnerId);
    }
    this.scheduleNext();
  }

  async checkRunner(runnerId: string): Promise<void> {
    if (this.disposed || this.inFlightRunners.has(runnerId)) return;
    const now = this.now();
    const backoffUntil = this.retryAfter.get(runnerId) ?? 0;
    if (now < backoffUntil) {
      this.scheduleNext();
      return;
    }

    this.inFlightRunners.add(runnerId);
    try {
      const map = await this.readMap();
      const state = map[runnerId];
      if (!state?.enabled) return;

      const usage = this.deps.usageForRunner(runnerId);
      const initialReport = await usage.providerPlans();
      const initialCodex = initialReport.providers.find(
        (plan) => plan.engine === "codex"
      );
      const checkNow = this.now();
      const initialCandidate = findNextExpiringReset(initialCodex, checkNow);
      if (!initialCandidate) {
        this.knownTriggerAt.delete(runnerId);
        return;
      }

      const initialTriggerAt = initialCandidate.expiresMs - this.leadTimeMs;
      this.knownTriggerAt.set(runnerId, initialTriggerAt);
      if (checkNow < initialTriggerAt) return;

      // Skip if this oldest credit was already handled or left in an uncertain state.
      if (state.attempts[initialCandidate.key]) return;

      // Confirm against a fresh, uncached live report before spending a credit.
      // Invalidating first guarantees a failed/checking refresh cannot return a
      // retained previous plan from the reporter cache.
      usage.providerPlans.invalidate?.();
      const freshReport = await usage.providerPlans({ force: true });
      const freshCodex = freshReport.providers.find(
        (plan) => plan.engine === "codex"
      );
      const redeemNow = this.now();
      if (
        !isFreshLiveCodexPlan(
          freshCodex,
          redeemNow,
          this.freshObservationMaxAgeMs
        )
      ) {
        this.retryAfter.set(runnerId, redeemNow + this.retryMs);
        return;
      }
      const candidate = findNextExpiringReset(freshCodex, redeemNow);
      if (!candidate) {
        this.knownTriggerAt.delete(runnerId);
        return;
      }
      const triggerAt = candidate.expiresMs - this.leadTimeMs;
      this.knownTriggerAt.set(runnerId, triggerAt);
      if (redeemNow < triggerAt || redeemNow >= candidate.expiresMs) return;

      // Re-check persisted state & atomically record pending attempt before redeeming.
      const requestId = randomUUID();
      const attemptAt = new Date(redeemNow).toISOString();
      const claimed = await this.mutateMap((latest) => {
        const current = latest[runnerId];
        if (!current?.enabled) return false;
        pruneOldAttempts(current, redeemNow);
        if (current.attempts[candidate.key]) return false;
        current.attempts[candidate.key] = {
          requestId,
          expiresAt: candidate.expiresAt,
          status: "pending",
          at: attemptAt,
        };
        return true;
      });
      if (!claimed) return;

      const result = await usage.redeemCodexReset(requestId);
      const finishedAt = new Date(this.now()).toISOString();

      await this.mutateMap((latest) => {
        const current = latest[runnerId] ?? emptyRunnerState();
        latest[runnerId] = current;
        pruneOldAttempts(current, this.now());

        if (result.outcome?.code === "ok") {
          current.attempts[candidate.key] = {
            requestId,
            expiresAt: candidate.expiresAt,
            status: "applied",
            at: finishedAt,
          };
          current.lastAttempt = {
            at: finishedAt,
            status: "applied",
            windowsReset: result.outcome.windowsReset,
            creditId: result.outcome.credit?.id ?? candidate.creditId,
            creditTitle: result.outcome.credit?.title ?? candidate.creditTitle,
          };
          this.retryAfter.delete(runnerId);
          this.knownTriggerAt.delete(runnerId);
          return;
        }

        if (result.outcome?.code === "nothing_to_reset") {
          // Definitively not spent: clear pending record and back off until retry.
          delete current.attempts[candidate.key];
          current.lastAttempt = {
            at: finishedAt,
            status: "nothing_to_reset",
            windowsReset: 0,
            creditId: candidate.creditId,
            creditTitle: candidate.creditTitle,
          };
          this.retryAfter.set(runnerId, this.now() + this.retryMs);
          return;
        }

        if (result.outcome?.code === "no_credit") {
          current.attempts[candidate.key] = {
            requestId,
            expiresAt: candidate.expiresAt,
            status: "no_credit",
            at: finishedAt,
          };
          current.lastAttempt = {
            at: finishedAt,
            status: "no_credit",
            windowsReset: 0,
            creditId: candidate.creditId,
            creditTitle: candidate.creditTitle,
          };
          this.retryAfter.delete(runnerId);
          this.knownTriggerAt.delete(runnerId);
          return;
        }

        if (result.error) {
          if (result.error.possiblyConsumed) {
            current.attempts[candidate.key] = {
              requestId,
              expiresAt: candidate.expiresAt,
              status: "uncertain",
              at: finishedAt,
            };
          } else {
            delete current.attempts[candidate.key];
            const delay =
              result.error.reason === "reset_in_progress"
                ? this.inProgressRetryMs
                : this.retryMs;
            this.retryAfter.set(runnerId, this.now() + delay);
          }
          current.lastAttempt = {
            at: finishedAt,
            status: "error",
            creditId: candidate.creditId,
            creditTitle: candidate.creditTitle,
            error: result.error.message,
          };
          return;
        }

        // Unknown non-ok outcome: treat as uncertain to avoid double-spending.
        current.attempts[candidate.key] = {
          requestId,
          expiresAt: candidate.expiresAt,
          status: "uncertain",
          at: finishedAt,
        };
        current.lastAttempt = {
          at: finishedAt,
          status: "error",
          creditId: candidate.creditId,
          creditTitle: candidate.creditTitle,
          error: result.outcome
            ? `Unexpected reset outcome: ${result.outcome.code}`
            : "Unexpected reset outcome.",
        };
      });

      this.deps.onChanged?.(runnerId);
    } catch (err) {
      this.warn(err, "codex auto-reset check failed");
    } finally {
      this.inFlightRunners.delete(runnerId);
      this.scheduleNext();
    }
  }

  private scheduleNext(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.disposed || this.enabledRunners.size === 0) return;

    const now = this.now();
    let nextDelay = this.pollMs;

    for (const runnerId of this.enabledRunners) {
      const backoff = this.retryAfter.get(runnerId);
      if (backoff && backoff > now) {
        nextDelay = Math.min(nextDelay, backoff - now);
        continue;
      }
      const triggerAt = this.knownTriggerAt.get(runnerId);
      if (triggerAt !== undefined && triggerAt > now) {
        nextDelay = Math.min(nextDelay, triggerAt - now);
      }
    }

    // Clamp to at least 1s to avoid tight loops on clock edges.
    const delayMs = Math.max(1_000, Math.min(nextDelay, this.pollMs));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.track(this.tick());
    }, delayMs);
    this.timer.unref?.();
  }

  private track(promise: Promise<void>): void {
    const wrapped = promise.catch((err) =>
      this.warn(err, "codex auto-reset background task failed")
    );
    this.activeChecks.add(wrapped);
    void wrapped.finally(() => this.activeChecks.delete(wrapped));
  }
}
