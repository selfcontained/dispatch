import type { ProviderPlansResponse } from "@dispatch/shared";
import { describe, expect, it, vi } from "vitest";

import {
  CODEX_AUTO_RESET_LEAD_TIME_MS,
  CODEX_AUTO_RESET_SETTING_KEY,
  CodexAutoResetService,
  findNextExpiringReset,
} from "../src/agents/codex-auto-reset.js";
import type { CodexResetResult } from "../src/agents/codex-reset.js";
import { createProviderPlansReporter } from "../src/agents/provider-plans-reporter.js";

function createMemoryPool() {
  const settings = new Map<string, string>();
  return {
    settings,
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes("SELECT value FROM settings")) {
        const key = String(params?.[0] ?? "");
        const value = settings.get(key);
        return { rows: value !== undefined ? [{ value }] : [] };
      }
      if (sql.includes("INSERT INTO settings")) {
        const key = String(params?.[0] ?? "");
        const value = String(params?.[1] ?? "");
        settings.set(key, value);
        return { rows: [] };
      }
      if (sql.includes("DELETE FROM settings")) {
        const key = String(params?.[0] ?? "");
        settings.delete(key);
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }),
  };
}

function makeReport(
  expiresAt: string | null,
  options: {
    available?: number;
    creditId?: string;
    includeItems?: boolean;
    observedAt?: string | null;
    source?: "live" | "local";
    unavailableReason?: string;
    checking?: boolean;
  } = {}
): ProviderPlansResponse {
  const available = options.available ?? 1;
  const creditId = options.creditId ?? "credit-1";
  const includeItems = options.includeItems ?? true;
  const observedAt =
    options.observedAt === undefined
      ? "2026-10-20T10:00:00Z"
      : options.observedAt;
  return {
    checkedAt: observedAt ?? "2026-10-20T10:00:00Z",
    providers: [
      {
        engine: "codex",
        plan: "Pro",
        observedAt,
        source: options.source ?? "live",
        ...(options.unavailableReason
          ? { unavailableReason: options.unavailableReason }
          : {}),
        ...(options.checking ? { checking: true } : {}),
        windows: [
          {
            id: "session",
            label: "5-hour",
            usedPercent: 60,
            resetsAt: "2026-10-20T14:00:00Z",
          },
        ],
        limitResets: {
          available,
          applicable: available,
          oldestExpiresAt: expiresAt,
          ...(includeItems && expiresAt
            ? {
                items: [
                  {
                    id: creditId,
                    title: "Full reset",
                    grantedAt: "2026-10-01T00:00:00Z",
                    expiresAt,
                  },
                ],
              }
            : {}),
        },
      },
    ],
  };
}

function okResult(creditId = "credit-1", windowsReset = 2): CodexResetResult {
  return {
    outcome: {
      code: "ok",
      windowsReset,
      credit: {
        id: creditId,
        title: "Full reset",
        expiresAt: "2026-10-20T10:25:00Z",
      },
    },
    error: null,
    usage: makeReport(null, { available: 0, includeItems: false }),
    refreshError: null,
  };
}

describe("findNextExpiringReset", () => {
  const now = Date.parse("2026-10-20T10:00:00Z");

  it("picks the oldest future dated item and ignores bare dates or elapsed items", () => {
    const candidate = findNextExpiringReset(
      {
        engine: "codex",
        plan: "Pro",
        observedAt: null,
        windows: [],
        limitResets: {
          available: 3,
          applicable: 3,
          oldestExpiresAt: "2026-10-19T10:00:00Z",
          items: [
            {
              id: "past",
              title: "Expired",
              grantedAt: null,
              expiresAt: "2026-10-19T10:00:00Z",
            },
            {
              id: "bare",
              title: "Bare date",
              grantedAt: null,
              expiresAt: "2026-10-21",
            },
            {
              id: "later",
              title: "Later",
              grantedAt: null,
              expiresAt: "2026-10-22T10:00:00Z",
            },
            {
              id: "soonest",
              title: "Soonest",
              grantedAt: null,
              expiresAt: "2026-10-20T10:25:00Z",
            },
          ],
        },
      },
      now
    );
    expect(candidate?.creditId).toBe("soonest");
    expect(candidate?.expiresAt).toBe("2026-10-20T10:25:00Z");
  });

  it("falls back to oldestExpiresAt when items are omitted", () => {
    const report = makeReport("2026-10-20T10:20:00Z", { includeItems: false });
    const candidate = findNextExpiringReset(report.providers[0], now);
    expect(candidate).toMatchObject({
      key: "expires:2026-10-20T10:20:00Z",
      creditId: null,
      expiresAt: "2026-10-20T10:20:00Z",
    });
  });

  it("returns null when no reset credits are available", () => {
    const report = makeReport("2026-10-20T10:20:00Z", { available: 0 });
    expect(findNextExpiringReset(report.providers[0], now)).toBeNull();
  });
});

describe("CodexAutoResetService", () => {
  it("defaults to disabled with 30m lead time and isolates runners", async () => {
    const pool = createMemoryPool();
    const providerPlans = vi.fn(async () => makeReport("2026-10-21T10:00:00Z"));
    const redeemCodexReset = vi.fn(async () => okResult());
    const service = new CodexAutoResetService({
      pool,
      usageForRunner: () => ({ providerPlans, redeemCodexReset }),
      now: () => Date.parse("2026-10-20T10:00:00Z"),
    });

    expect(await service.getSettings("runner-a")).toEqual({
      enabled: false,
      leadTimeMinutes: 30,
      lastAttempt: null,
    });

    const updated = await service.setEnabled("runner-a", true);
    await service.drain();
    expect(updated.enabled).toBe(true);
    expect((await service.getSettings("runner-a")).enabled).toBe(true);
    expect((await service.getSettings("runner-b")).enabled).toBe(false);
    expect(redeemCodexReset).not.toHaveBeenCalled();
    service.dispose();
  });

  it("does not redeem before the 30-minute window and redeems once inside it", async () => {
    const pool = createMemoryPool();
    let nowMs = Date.parse("2026-10-20T09:29:00Z"); // 31m before 10:00
    const expiresAt = "2026-10-20T10:00:00Z";
    const providerPlans = vi.fn(async () => makeReport(expiresAt));
    const redeemCodexReset = vi.fn(async () => okResult("credit-1", 2));
    const onChanged = vi.fn();

    const service = new CodexAutoResetService({
      pool,
      usageForRunner: () => ({ providerPlans, redeemCodexReset }),
      onChanged,
      now: () => nowMs,
      leadTimeMs: CODEX_AUTO_RESET_LEAD_TIME_MS,
    });

    await service.setEnabled("runner-a", true);
    await service.drain();
    expect(redeemCodexReset).not.toHaveBeenCalled();

    // Advance into the 30-minute window (29m before expiry).
    nowMs = Date.parse("2026-10-20T09:31:00Z");
    await service.checkRunner("runner-a");
    expect(providerPlans).toHaveBeenCalledWith({ force: true });
    expect(redeemCodexReset).toHaveBeenCalledTimes(1);
    const [requestId] = redeemCodexReset.mock.calls[0]!;
    expect(typeof requestId).toBe("string");

    const settings = await service.getSettings("runner-a");
    expect(settings.lastAttempt).toMatchObject({
      status: "applied",
      windowsReset: 2,
      creditId: "credit-1",
    });

    // A second check or restarted service must never double-spend the same credit.
    await service.checkRunner("runner-a");
    expect(redeemCodexReset).toHaveBeenCalledTimes(1);

    const restarted = new CodexAutoResetService({
      pool,
      usageForRunner: () => ({ providerPlans, redeemCodexReset }),
      now: () => nowMs,
    });
    await restarted.checkRunner("runner-a");
    expect(redeemCodexReset).toHaveBeenCalledTimes(1);

    service.dispose();
    restarted.dispose();
  });

  it("skips redemption if the live pre-check shows the credit is already gone", async () => {
    const pool = createMemoryPool();
    const nowMs = Date.parse("2026-10-20T09:40:00Z");
    const providerPlans = vi.fn(async (req?: { force?: boolean }) =>
      req?.force
        ? makeReport(null, { available: 0, includeItems: false })
        : makeReport("2026-10-20T10:00:00Z")
    );
    const redeemCodexReset = vi.fn(async () => okResult());

    const service = new CodexAutoResetService({
      pool,
      usageForRunner: () => ({ providerPlans, redeemCodexReset }),
      now: () => nowMs,
    });

    await service.setEnabled("runner-a", true);
    await service.drain();
    expect(providerPlans).toHaveBeenCalledWith({ force: true });
    expect(redeemCodexReset).not.toHaveBeenCalled();
    service.dispose();
  });

  it("backs off on nothing_to_reset and retries once backoff elapses", async () => {
    const pool = createMemoryPool();
    let nowMs = Date.parse("2026-10-20T09:35:00Z");
    const providerPlans = vi.fn(async () => makeReport("2026-10-20T10:00:00Z"));
    const redeemCodexReset = vi
      .fn<() => Promise<CodexResetResult>>()
      .mockResolvedValueOnce({
        outcome: { code: "nothing_to_reset", windowsReset: 0, credit: null },
        error: null,
        usage: makeReport("2026-10-20T10:00:00Z"),
        refreshError: null,
      })
      .mockResolvedValueOnce(okResult("credit-1", 1));

    const service = new CodexAutoResetService({
      pool,
      usageForRunner: () => ({ providerPlans, redeemCodexReset }),
      now: () => nowMs,
      retryMs: 5 * 60_000,
    });

    await service.setEnabled("runner-a", true);
    await service.drain();
    expect(redeemCodexReset).toHaveBeenCalledTimes(1);
    expect((await service.getSettings("runner-a")).lastAttempt?.status).toBe(
      "nothing_to_reset"
    );

    // Still inside backoff (2 minutes later): should not retry yet.
    nowMs += 2 * 60_000;
    await service.checkRunner("runner-a");
    expect(redeemCodexReset).toHaveBeenCalledTimes(1);

    // Past 5-minute backoff: retries and succeeds.
    nowMs += 4 * 60_000;
    await service.checkRunner("runner-a");
    expect(redeemCodexReset).toHaveBeenCalledTimes(2);
    expect((await service.getSettings("runner-a")).lastAttempt?.status).toBe(
      "applied"
    );
    service.dispose();
  });

  it("never retries automatically after an uncertain failure", async () => {
    const pool = createMemoryPool();
    let nowMs = Date.parse("2026-10-20T09:40:00Z");
    const providerPlans = vi.fn(async () => makeReport("2026-10-20T10:00:00Z"));
    const redeemCodexReset = vi.fn(
      async (): Promise<CodexResetResult> => ({
        outcome: null,
        error: {
          reason: "request_failed",
          message: "ChatGPT did not answer",
          possiblyConsumed: true,
        },
        usage: null,
        refreshError: null,
      })
    );

    const service = new CodexAutoResetService({
      pool,
      usageForRunner: () => ({ providerPlans, redeemCodexReset }),
      now: () => nowMs,
      retryMs: 60_000,
    });

    await service.setEnabled("runner-a", true);
    await service.drain();
    expect(redeemCodexReset).toHaveBeenCalledTimes(1);
    expect((await service.getSettings("runner-a")).lastAttempt).toMatchObject({
      status: "error",
      error: "ChatGPT did not answer",
    });

    nowMs += 10 * 60_000;
    await service.checkRunner("runner-a");
    expect(redeemCodexReset).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it("triggers from observeReport when an enabled runner reports an expiring credit", async () => {
    const pool = createMemoryPool();
    let nowMs = Date.parse("2026-10-20T08:00:00Z");
    const expiresAt = "2026-10-20T10:00:00Z";
    const providerPlans = vi.fn(async () => makeReport(expiresAt));
    const redeemCodexReset = vi.fn(async () => okResult());

    const service = new CodexAutoResetService({
      pool,
      usageForRunner: () => ({ providerPlans, redeemCodexReset }),
      now: () => nowMs,
    });

    await service.setEnabled("runner-a", true);
    await service.drain();
    expect(redeemCodexReset).not.toHaveBeenCalled();

    nowMs = Date.parse("2026-10-20T09:45:00Z");
    service.observeReport("runner-a", makeReport(expiresAt));
    await service.drain();
    expect(redeemCodexReset).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it("rejects retained or unavailable usage from the real reporter before spending", async () => {
    const pool = createMemoryPool();
    let nowMs = Date.parse("2026-10-20T09:40:00Z");
    const expiresAt = "2026-10-20T10:00:00Z";
    let calls = 0;
    const reporter = createProviderPlansReporter({
      load: async () => {
        calls += 1;
        if (calls === 1) {
          return makeReport(expiresAt, {
            observedAt: new Date(nowMs).toISOString(),
          });
        }
        // Subsequent forced refresh fails transiently.
        return {
          checkedAt: new Date(nowMs).toISOString(),
          providers: [
            {
              engine: "codex",
              plan: "Pro",
              observedAt: null,
              windows: [],
              unavailableReason: "Could not refresh Codex plan usage.",
            },
          ],
        };
      },
    });
    const redeemCodexReset = vi.fn(async () => okResult());

    const service = new CodexAutoResetService({
      pool,
      usageForRunner: () => ({ providerPlans: reporter, redeemCodexReset }),
      now: () => nowMs,
      retryMs: 5 * 60_000,
    });

    await service.setEnabled("runner-a", true);
    await service.drain();
    expect(calls).toBe(2);
    expect(redeemCodexReset).not.toHaveBeenCalled();

    // Also verify a retained-style report with unavailableReason / checking / stale observedAt is rejected even without invalidate().
    const stalePlans = vi.fn(async (req?: { force?: boolean }) =>
      req?.force
        ? makeReport(expiresAt, {
            observedAt: new Date(nowMs - 10 * 60_000).toISOString(),
            unavailableReason: "Could not refresh Codex plan usage.",
          })
        : makeReport(expiresAt, { observedAt: new Date(nowMs).toISOString() })
    );
    const service2 = new CodexAutoResetService({
      pool: createMemoryPool(),
      usageForRunner: () => ({
        providerPlans: stalePlans,
        redeemCodexReset,
      }),
      now: () => nowMs,
    });
    await service2.setEnabled("runner-a", true);
    await service2.drain();
    expect(redeemCodexReset).not.toHaveBeenCalled();

    service.dispose();
    service2.dispose();
  });

  it("persists a pending attempt before redeeming and suppresses spend on restart", async () => {
    const pool = createMemoryPool();
    const nowMs = Date.parse("2026-10-20T09:40:00Z");
    const expiresAt = "2026-10-20T10:00:00Z";
    const providerPlans = vi.fn(async () =>
      makeReport(expiresAt, { observedAt: new Date(nowMs).toISOString() })
    );

    let resolveRedeem!: (result: CodexResetResult) => void;
    let sawPendingInDb = false;
    let restartedRedeemed = false;

    const redeemCodexReset = vi.fn(async (requestId?: string) => {
      const stored = JSON.parse(
        pool.settings.get(CODEX_AUTO_RESET_SETTING_KEY) ?? "{}"
      ) as Record<
        string,
        { attempts?: Record<string, { status: string; requestId: string }> }
      >;
      const pending = stored["runner-a"]?.attempts?.["credit-1"];
      sawPendingInDb =
        pending?.status === "pending" && pending.requestId === requestId;

      // Simulate a process restart while the first redemption is still pending.
      const restartedRedeem = vi.fn(async () => {
        restartedRedeemed = true;
        return okResult();
      });
      const restarted = new CodexAutoResetService({
        pool,
        usageForRunner: () => ({
          providerPlans,
          redeemCodexReset: restartedRedeem,
        }),
        now: () => nowMs,
      });
      await restarted.checkRunner("runner-a");
      restarted.dispose();

      return new Promise<CodexResetResult>((resolve) => {
        resolveRedeem = resolve;
      });
    });

    const service = new CodexAutoResetService({
      pool,
      usageForRunner: () => ({ providerPlans, redeemCodexReset }),
      now: () => nowMs,
    });

    await service.setEnabled("runner-a", true);
    await vi.waitFor(() => expect(redeemCodexReset).toHaveBeenCalledTimes(1));
    expect(sawPendingInDb).toBe(true);
    expect(restartedRedeemed).toBe(false);

    resolveRedeem(okResult());
    await service.drain();
    service.dispose();
  });

  it("never calls redeemCodexReset if persisting the pending attempt fails", async () => {
    const pool = createMemoryPool();
    const nowMs = Date.parse("2026-10-20T09:40:00Z");
    const expiresAt = "2026-10-20T10:00:00Z";
    const providerPlans = vi.fn(async () =>
      makeReport(expiresAt, { observedAt: new Date(nowMs).toISOString() })
    );
    const redeemCodexReset = vi.fn(async () => okResult());
    const warn = vi.fn();

    const service = new CodexAutoResetService({
      pool,
      usageForRunner: () => ({ providerPlans, redeemCodexReset }),
      warn,
      now: () => nowMs,
    });

    // Enable first (1st write succeeds), then fail the pending-attempt write.
    let writeCount = 0;
    const baseQuery = pool.query.getMockImplementation()!;
    pool.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes("INSERT INTO settings")) {
        writeCount += 1;
        if (writeCount >= 2) {
          throw new Error("simulated DB write failure");
        }
      }
      return baseQuery(sql, params);
    });

    await service.setEnabled("runner-a", true);
    await service.drain();
    expect(redeemCodexReset).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    service.dispose();
  });
});
