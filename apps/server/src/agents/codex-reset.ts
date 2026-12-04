import { applied } from "@dispatch/runner-protocol/contract";
import {
  mutationOutcome,
  type CallResult,
} from "@dispatch/runner-protocol/contract";
import { randomUUID } from "node:crypto";
import type { ProviderPlansResponse } from "@dispatch/shared";
import {
  CodexResetError,
  type CodexResetOutcome,
} from "@dispatch/runner-protocol/engine-plans";
import { createProviderPlansReporter } from "./provider-plans-reporter.js";

export type CodexResetResult = {
  outcome: CodexResetOutcome | null;
  error: { reason: string; message: string; possiblyConsumed: boolean } | null;
  usage: ProviderPlansResponse | null;
  refreshError: string | null;
};
export type RedeemCodexReset = (
  idempotencyKey?: string
) => Promise<CodexResetResult>;

// Main has one active spend for the entire Dispatch process; replay maps stay scoped.
const processSpend = { active: false };

/** Process-local, account-wide protection shared by HTTP and MCP. Entries (including
 * ambiguous failures) live for ten minutes after completion. Never evict a live
 * entry to admit work. Restarting this process loses protection; callers must reuse
 * their UUID on retries, including after a lost response. No automatic retries.
 * Legacy UI clients without a key share one retained operation for this interval,
 * except definitive no-spend outcomes/auth failures, which can safely be retried.
 */
export function createCodexResetCoordinator(deps: {
  consume: (requestId: string) => Promise<CodexResetOutcome>;
  providerPlans: ((request?: {
    force?: boolean;
  }) => Promise<ProviderPlansResponse>) & { invalidate?: () => void };
  now?: () => number;
}): RedeemCodexReset {
  const retentionMs = 10 * 60_000;
  const maxEntries = 1024;
  const now = deps.now ?? Date.now;
  const entries = new Map<
    string,
    { expiresAt: number; result: Promise<CodexResetResult> }
  >();
  return (idempotencyKey) => {
    const key = idempotencyKey ?? "legacy-ui";
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= now()) entries.delete(id);
    }
    const previous = entries.get(key);
    if (previous) return previous.result;
    if (processSpend.active || entries.size >= maxEntries) {
      return Promise.resolve({
        outcome: null,
        error: {
          reason: processSpend.active
            ? "reset_in_progress"
            : "idempotency_capacity",
          message: processSpend.active
            ? "Another account-shared reset is in progress. Check usage before making a new request."
            : "Reset replay protection is full. Wait ten minutes before making a new request.",
          possiblyConsumed: false,
        },
        usage: null,
        refreshError: null,
      });
    }
    processSpend.active = true;
    const entry = {
      expiresAt: Infinity,
      result: undefined! as Promise<CodexResetResult>,
    };
    // Defer execution so synchronous callbacks cannot run before the entry exists.
    entry.result = Promise.resolve()
      .then(async () => {
        let outcome: CodexResetOutcome | null = null;
        let error: CodexResetResult["error"] = null;
        let usage: ProviderPlansResponse | null = null;
        let refreshError: string | null = null;
        try {
          outcome = await deps.consume(idempotencyKey ?? randomUUID());
        } catch (failure) {
          error = {
            reason:
              failure instanceof CodexResetError
                ? failure.reason
                : "unexpected",
            message:
              failure instanceof CodexResetError
                ? failure.message
                : "Reset execution failed; whether a credit was spent is unknown. Check usage before retrying.",
            possiblyConsumed: !(
              failure instanceof CodexResetError &&
              ["not_signed_in", "login_expired"].includes(failure.reason)
            ),
          };
        }
        try {
          if (outcome || (error && error.reason !== "not_signed_in"))
            deps.providerPlans.invalidate?.();
          usage = await deps.providerPlans({ force: true });
          const codex = usage.providers.find((plan) => plan.engine === "codex");
          refreshError = !codex
            ? "Refreshed usage did not include Codex."
            : (codex.unavailableReason ?? null);
        } catch (failure) {
          refreshError =
            failure instanceof Error
              ? failure.message
              : "Usage refresh failed.";
        }
        if (
          !idempotencyKey &&
          (error?.possiblyConsumed === false ||
            outcome?.code === "nothing_to_reset" ||
            outcome?.code === "no_credit")
        ) {
          entries.delete(key);
        }
        return { outcome, error, usage, refreshError };
      })
      .finally(() => {
        processSpend.active = false;
        entry.expiresAt = now() + retentionMs;
      });
    entries.set(key, entry);
    return entry.result;
  };
}

/** Dispatch owns caches and replay protection; the runner performs host acts only. */
export function createRunnerUsage(calls: {
  call<K extends "engine.usage" | "engine.quota.reset">(
    op: K,
    request: import("@dispatch/runner-protocol/contract").Req<K>,
    options?: { signal?: AbortSignal }
  ): Promise<import("@dispatch/runner-protocol/contract").CallResult<K>>;
}) {
  const providerPlans = createProviderPlansReporter({
    load: async (request) => {
      try {
        return (await calls.call(
          "engine.usage",
          request ?? {}
        )) as ProviderPlansResponse;
      } catch (failure) {
        return {
          checkedAt: new Date().toISOString(),
          providers: (["claude", "codex"] as const).map((engine) => ({
            engine,
            plan: null,
            observedAt: null,
            windows: [],
            unavailableReason:
              failure instanceof Error
                ? failure.message
                : "Usage refresh failed.",
          })),
        };
      }
    },
  });
  const redeemCodexReset = createCodexResetCoordinator({
    providerPlans,
    consume: async (requestId) => {
      const request = { engine: "codex", account: "", requestId };
      const result = applied(
        await mutationOutcome(
          calls.call("engine.quota.reset", request),
          (signal) => calls.call("engine.quota.reset", request, { signal })
        )
      );
      if (result.error)
        throw new CodexResetError(
          result.error.reason as ConstructorParameters<
            typeof CodexResetError
          >[0],
          result.error.message
        );
      return {
        code: result.code,
        windowsReset: result.windowsReset,
        credit: result.credit ?? null,
      };
    },
  });
  return { providerPlans, redeemCodexReset };
}
