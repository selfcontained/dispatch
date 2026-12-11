import { createProviderPlansReporter } from "../src/workload/agents/provider-plans.js";
import { describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, utimes, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CodexResetError } from "@dispatch/runner-protocol/engine-plans";
import {
  consumeCodexLimitReset,
  loadProviderPlans,
  loadWorkloadProviderPlans,
  parseClaudeCache,
  parseClaudeUtilization,
  parseCodexRollout,
} from "../src/workload/agents/provider-plans.js";

type AntigravityProbe = NonNullable<
  NonNullable<
    Parameters<typeof createProviderPlansReporter>[0]
  >["probeAntigravity"]
>;

const NOW = new Date("2026-09-24T12:00:00Z");

const codexLine = (timestamp: string, primary: number, secondary: number) =>
  JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        plan_type: "pro",
        primary: {
          used_percent: primary,
          window_minutes: 300,
          resets_at: 1790000000,
        },
        secondary: {
          used_percent: secondary,
          window_minutes: 10080,
          resets_at: 1790500000,
        },
      },
    },
  });

const claudeUtilization = {
  five_hour: { utilization: 42, resets_at: "2026-09-24T15:00:00Z" },
  seven_day: { utilization: 7, resets_at: "2026-09-30T00:00:00Z" },
};

describe("parseCodexRollout", () => {
  it("takes the newest rate limits and names the windows", () => {
    const raw = [
      '{"partial line from the middle of a file',
      codexLine("2026-09-24T10:00:00Z", 10, 1),
      codexLine("2026-09-24T11:00:00Z", 55, 12),
      '{"type":"event_msg","payload":{"type":"agent_message"}}',
    ].join("\n");
    expect(parseCodexRollout(raw)).toEqual({
      engine: "codex",
      plan: "Pro",
      observedAt: "2026-09-24T11:00:00Z",
      source: "local",
      windows: [
        {
          id: "primary",
          label: "5-hour",
          usedPercent: 55,
          resetsAt: new Date(1790000000 * 1000).toISOString(),
        },
        {
          id: "secondary",
          label: "Weekly",
          usedPercent: 12,
          resetsAt: new Date(1790500000 * 1000).toISOString(),
        },
      ],
    });
  });

  it("says so when there is nothing", () => {
    const plan = parseCodexRollout("");
    expect(plan.windows).toEqual([]);
    expect(plan.unavailableReason).toMatch(/Codex/);
    expect(plan.source).toBe("local");
  });

  it("reads credits and limit status from rollout rate limits", () => {
    const line = JSON.parse(codexLine(NOW.toISOString(), 100, 0));
    line.payload.rate_limits.credits = {
      has_credits: true,
      unlimited: false,
      balance: "62500.0000000000",
    };
    line.payload.rate_limits.spend_control_reached = true;
    expect(parseCodexRollout(JSON.stringify(line))).toMatchObject({
      credits: { balance: 62500, unlimited: false },
      limitReached: true,
      source: "local",
    });
  });
});

describe("parseClaudeCache", () => {
  it("reads what Claude Code's /usage cached", () => {
    const plan = parseClaudeCache(
      JSON.stringify({
        cachedUsageUtilization: {
          fetchedAtMs: NOW.valueOf(),
          utilization: claudeUtilization,
        },
      })
    );
    expect(plan.windows.map((w) => [w.label, w.usedPercent])).toEqual([
      ["5-hour", 42],
      ["Weekly", 7],
    ]);
    expect(plan.observedAt).toBe(NOW.toISOString());
  });

  it("keeps the provider's severity on each window", () => {
    const plan = parseClaudeUtilization(
      {
        limits: [
          {
            kind: "session",
            percent: 91,
            severity: "warning",
            resets_at: "2026-09-24T15:00:00Z",
          },
          { kind: "weekly_all", percent: 7, resets_at: null },
        ],
      },
      null
    );
    expect(plan.windows.map((w) => w.severity)).toEqual(["warning", undefined]);
  });

  it("says when extra usage is switched off, and why", () => {
    const plan = parseClaudeUtilization(
      {
        ...claudeUtilization,
        spend: {
          used: { amount_minor: 0, currency: "USD", exponent: 2 },
          limit: { amount_minor: 10000, currency: "USD", exponent: 2 },
          enabled: false,
          disabled_reason: "out_of_credits",
        },
      },
      null
    );
    expect(plan.spend).toEqual({
      used: 0,
      limit: 100,
      currency: "USD",
      enabled: false,
      disabledReason: "out_of_credits",
    });
  });
});

describe("loadProviderPlans", () => {
  const files: Record<string, string> = {
    "/home/.claude/.credentials.json": JSON.stringify({
      claudeAiOauth: { accessToken: "tok", expiresAt: NOW.valueOf() + 60_000 },
    }),
  };
  const read = async (file: string) => {
    const hit = files[file];
    if (hit === undefined) throw new Error("ENOENT");
    return hit;
  };
  const fallback = codexLine("2026-09-24T09:00:00Z", 30, 3);
  const codexAuth = JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: "codex-token", account_id: "account-123" },
  });
  const codexUsage = {
    plan_type: "pro",
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: {
        used_percent: 0,
        limit_window_seconds: 604800,
        reset_after_seconds: 593939,
        reset_at: 1792687999,
      },
      secondary_window: null,
    },
    credits: {
      has_credits: true,
      unlimited: false,
      overage_limit_reached: false,
      balance: "62500.0000000000",
    },
    spend_control: { reached: false, individual_limit: null },
    rate_limit_reached_type: null,
    rate_limit_reset_credits: {
      available_count: 3,
      applicable_available_count: 0,
    },
  };
  const codexOptions = (auth?: string) => ({
    now: NOW,
    homeDir: "/home",
    env: {},
    platform: "linux" as const,
    antigravityBin: null,
    read: async (file: string) =>
      file === "/home/.codex/auth.json" && auth !== undefined
        ? auth
        : read(file),
    codexFiles: async () => ["/rollout"],
    readTail: async () => fallback,
  });

  it("fetches live Codex usage with its existing login and maps weekly-only quota and credits", async () => {
    const fetchUsage = vi.fn(
      async (url: string, _init?: RequestInit) =>
        new Response(
          JSON.stringify(
            url.includes("chatgpt.com") ? codexUsage : claudeUtilization
          )
        )
    );
    const report = await loadProviderPlans({
      ...codexOptions(codexAuth),
      fetchUsage: fetchUsage as unknown as typeof fetch,
    });
    // Anthropic once, ChatGPT twice: the usage report and the resets list.
    expect(fetchUsage).toHaveBeenCalledTimes(3);
    expect(
      fetchUsage.mock.calls.filter(([url]) => url.endsWith("/wham/usage"))
    ).toHaveLength(1);
    const [, init] = fetchUsage.mock.calls.find(([url]) =>
      url.includes("chatgpt.com")
    )! as [string, RequestInit];
    expect(init).toMatchObject({
      redirect: "error",
      headers: {
        Authorization: "Bearer codex-token",
        "ChatGPT-Account-Id": "account-123",
      },
    });
    expect(init.signal).toBeDefined();
    expect(report.providers[1]).toMatchObject({
      plan: "Pro",
      source: "live",
      observedAt: NOW.toISOString(),
      credits: { balance: 62500, unlimited: false },
      limitResets: { available: 3, applicable: 0 },
      limitReached: false,
      windows: [
        {
          id: "primary",
          label: "Weekly",
          usedPercent: 0,
          resetsAt: new Date(1792687999 * 1000).toISOString(),
        },
      ],
    });
    expect(report.providers[1]?.windows).toHaveLength(1);
  });

  it.each([
    ["missing auth", undefined],
    ["API key mode", JSON.stringify({ auth_mode: "apikey" })],
  ])("uses rollout silently for %s", async (_name, auth) => {
    const warn = vi.fn();
    const fetchUsage = vi.fn(
      async () => new Response(JSON.stringify(claudeUtilization))
    );
    const report = await loadProviderPlans({
      ...codexOptions(auth),
      fetchUsage: fetchUsage as unknown as typeof fetch,
      log: { warn },
    });
    expect(fetchUsage).toHaveBeenCalledTimes(1);
    expect(report.providers[1]).toMatchObject({
      source: "local",
      observedAt: "2026-09-24T09:00:00Z",
    });
    expect(report.providers[1]?.unavailableReason).toBeUndefined();
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      "could not refresh Codex plan usage"
    );
  });

  const expiredToken = `x.${Buffer.from(
    JSON.stringify({ exp: Math.floor(NOW.valueOf() / 1000) - 1 })
  ).toString("base64url")}.x`;

  it.each([
    // An expired token is never sent; otherwise the usage report and the resets
    // list are both asked (the count is of ChatGPT requests).
    [
      "expired JWT",
      "expired",
      "login_expired",
      0,
      /login on this machine has expired/,
    ],
    [
      "401",
      "unauthorized",
      "login_rejected",
      2,
      /login on this machine has expired/,
    ],
    [
      "network failure",
      "network",
      "request_failed",
      2,
      /Could not refresh Codex/,
    ],
  ])(
    "falls back with a reason for %s",
    async (_name, failure, reason, codexCalls, message) => {
      const token = failure === "expired" ? expiredToken : "codex-token";
      const auth = JSON.stringify({
        tokens: { access_token: token, account_id: "account-123" },
      });
      const fetchUsage = vi.fn(async (url: string, _init?: RequestInit) => {
        if (!url.includes("chatgpt.com"))
          return new Response(JSON.stringify(claudeUtilization));
        if (failure === "network") throw new Error("offline");
        return new Response("", { status: 401 });
      });
      const warn = vi.fn();
      const report = await loadProviderPlans({
        ...codexOptions(auth),
        fetchUsage: fetchUsage as unknown as typeof fetch,
        log: { warn },
      });
      expect(
        fetchUsage.mock.calls.filter(([url]) => url.includes("chatgpt.com"))
      ).toHaveLength(codexCalls);
      expect(report.providers[1]?.source).toBe("local");
      expect(report.providers[1]?.windows[0]?.usedPercent).toBe(30);
      expect(report.providers[1]?.unavailableReason).toMatch(message);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason }),
        "could not refresh Codex plan usage"
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
    }
  );

  it("chooses the newest timestamp from every candidate tail", async () => {
    const report = await loadProviderPlans({
      ...codexOptions(),
      codexFiles: async () => ["/mtime-new", "/mtime-old"],
      readTail: async (file) =>
        file === "/mtime-new"
          ? codexLine("2026-09-24T08:00:00Z", 80, 2)
          : codexLine("2026-09-24T10:00:00Z", 10, 1),
    });
    expect(report.providers[1]?.observedAt).toBe("2026-09-24T10:00:00Z");
  });

  it("considers all files in the newest day before limiting to twelve", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codex-rollouts-"));
    try {
      const day = path.join(root, "sessions", "2026", "09", "24");
      await mkdir(day, { recursive: true });
      for (let i = 0; i < 13; i++) {
        const file = path.join(day, `${String(i).padStart(2, "0")}.jsonl`);
        await writeFile(
          file,
          i === 0 ? codexLine("2026-09-24T00:00:00Z", 0, 0) : ""
        );
        await utimes(
          file,
          new Date(NOW.valueOf() + (i === 0 ? 100_000 : i * 1000)),
          new Date(NOW.valueOf() + (i === 0 ? 100_000 : i * 1000))
        );
      }
      const report = await loadProviderPlans({
        now: NOW,
        homeDir: "/home",
        env: { CODEX_HOME: root },
        platform: "linux",
        antigravityBin: null,
        read,
        fetchUsage: vi.fn(
          async () => new Response(JSON.stringify(claudeUtilization))
        ) as unknown as typeof fetch,
      });
      expect(report.providers[1]?.observedAt).toBe("2026-09-24T00:00:00Z");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("asks Anthropic with the signed-in token and reads Codex's newest rollout", async () => {
    const fetchUsage = vi.fn(
      async () => new Response(JSON.stringify(claudeUtilization))
    );
    const report = await loadProviderPlans({
      now: NOW,
      homeDir: "/home",
      env: {},
      platform: "linux",
      antigravityBin: null,
      read,
      fetchUsage: fetchUsage as unknown as typeof fetch,
      codexFiles: async () => ["/new", "/old"],
      readTail: async (file) =>
        file === "/new" ? "" : codexLine("2026-09-24T09:00:00Z", 30, 3),
    });
    expect(fetchUsage).toHaveBeenCalledTimes(1);
    const [, init] = fetchUsage.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer tok"
    );
    const [claude, codex] = report.providers;
    expect(claude?.windows.map((w) => w.usedPercent)).toEqual([42, 7]);
    expect(claude?.unavailableReason).toBeUndefined();
    // The newest rollout had no report; the next one did.
    expect(codex?.windows.map((w) => w.usedPercent)).toEqual([30, 3]);
  });

  it("explains a Claude login that is not there, without calling out", async () => {
    const fetchUsage = vi.fn();
    const report = await loadProviderPlans({
      now: NOW,
      homeDir: "/nobody",
      env: {},
      platform: "linux",
      antigravityBin: null,
      read,
      fetchUsage: fetchUsage as unknown as typeof fetch,
      codexFiles: async () => [],
    });
    expect(fetchUsage).not.toHaveBeenCalled();
    expect(report.providers[0]?.unavailableReason).toMatch(/not signed in/);
  });

  // T31: pinned against origin/main before rerouting host reads through EnginePort.
  it("retains main's snapshot presentation and provider order after live reads fail", async () => {
    const observedAt = "2026-09-24T09:00:00Z";
    const fetchUsage = vi.fn(async () => {
      throw new Error("fixture offline");
    });
    const report = await loadProviderPlans({
      ...codexOptions(codexAuth),
      read: async (file) =>
        file === "/home/.claude.json"
          ? JSON.stringify({
              cachedUsageUtilization: {
                fetchedAtMs: Date.parse(observedAt),
                utilization: claudeUtilization,
              },
            })
          : file === "/home/.codex/auth.json"
            ? codexAuth
            : read(file),
      fetchUsage: fetchUsage as unknown as typeof fetch,
    });
    expect(report.checkedAt).toBe(NOW.toISOString());
    expect(report.providers.map(({ engine }) => engine)).toEqual([
      "claude",
      "codex",
      "antigravity",
    ]);
    expect(report.providers[0]).toEqual({
      ...parseClaudeUtilization(
        claudeUtilization,
        new Date(observedAt).toISOString()
      ),
      unavailableReason:
        "Could not refresh Claude plan usage. Open /usage in Claude Code to refresh its local report.",
    });
    expect(report.providers[1]).toEqual({
      ...parseCodexRollout(fallback),
      unavailableReason:
        "Could not refresh Codex plan usage; showing the last report Codex left on this machine.",
    });
    expect(fetchUsage).toHaveBeenCalledTimes(3);
  });

  it("caches, and a forced refresh inside the floor still reuses", async () => {
    let calls = 0;
    const reporter = createProviderPlansReporter({
      homeDir: "/nobody",
      env: {},
      platform: "linux",
      antigravityBin: null,
      read,
      codexFiles: async () => {
        calls += 1;
        return [];
      },
    });
    await reporter();
    await reporter();
    await reporter({ force: true });
    expect(calls).toBe(1);
  });

  it("drops a load that was in flight when invalidated, and reads afresh", async () => {
    // The first load is held until after the invalidation; a read made in
    // between must not join it, and its late answer must not fill the cache.
    let release: (() => void) | null = null;
    let loads = 0;
    const fetchUsage = vi.fn(async (url: string, _init?: RequestInit) => {
      if (!url.includes("chatgpt.com"))
        return new Response(JSON.stringify(claudeUtilization));
      if (url.endsWith("/wham/usage")) {
        loads += 1;
        const nth = loads;
        if (nth === 1) await new Promise<void>((r) => (release = r));
        return new Response(
          JSON.stringify({
            ...codexUsage,
            rate_limit: {
              ...codexUsage.rate_limit,
              primary_window: {
                ...codexUsage.rate_limit.primary_window,
                used_percent: nth === 1 ? 99 : 0,
              },
            },
          })
        );
      }
      return new Response(JSON.stringify(codexUsage));
    });
    const reporter = createProviderPlansReporter({
      ...codexOptions(codexAuth),
      fetchUsage: fetchUsage as unknown as typeof fetch,
    });
    const stale = reporter();
    await vi.waitFor(() => expect(release).not.toBeNull());
    reporter.invalidate();
    const fresh = reporter();
    release!();
    const [staleReport, freshReport] = await Promise.all([stale, fresh]);
    expect(staleReport.providers[1]?.windows[0]?.usedPercent).toBe(99);
    expect(freshReport.providers[1]?.windows[0]?.usedPercent).toBe(0);
    // The cache holds the fresh answer, not the stale one that landed later.
    expect((await reporter()).providers[1]?.windows[0]?.usedPercent).toBe(0);
    expect(loads).toBe(2);
  });

  it("keeps the last good Codex windows when a later refresh fails", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      let usageCalls = 0;
      const fetchUsage = vi.fn(async (url: string, _init?: RequestInit) => {
        if (!url.includes("chatgpt.com"))
          return new Response(JSON.stringify(claudeUtilization));
        if (url.endsWith("/wham/usage")) {
          usageCalls += 1;
          if (usageCalls === 2) throw new Error("offline");
        }
        return new Response(JSON.stringify(codexUsage));
      });
      const reporter = createProviderPlansReporter({
        ...codexOptions(codexAuth),
        fetchUsage: fetchUsage as unknown as typeof fetch,
      });
      const first = await reporter();
      vi.setSystemTime(new Date(NOW.valueOf() + 60_000));
      const second = await reporter({ force: true });
      expect(first.providers[1]?.source).toBe("live");
      expect(second.providers[1]).toMatchObject({
        source: "live",
        observedAt: NOW.toISOString(),
        unavailableReason: expect.stringMatching(/Could not refresh Codex/),
      });
      expect(second.providers[1]?.windows).toEqual(first.providers[1]?.windows);
    } finally {
      vi.useRealTimers();
    }
  });

  const codexResets = {
    credits: [
      {
        id: "RateLimitResetCredit_b",
        status: "available",
        granted_at: "2026-09-29T19:12:54Z",
        expires_at: "2026-10-29T19:12:54Z",
        title: "Full reset",
      },
      {
        id: "RateLimitResetCredit_a",
        status: "available",
        granted_at: "2026-09-22T21:00:57Z",
        expires_at: "2026-10-22T21:00:57Z",
        title: "Full reset",
      },
      {
        id: "RateLimitResetCredit_spent",
        status: "redeemed",
        expires_at: "2026-10-01T00:00:00Z",
        title: "Full reset",
      },
    ],
    available_count: 2,
    applicable_available_count: 0,
  };

  /** ChatGPT's two endpoints and Anthropic's, by URL. */
  const codexFetch = (consume?: (init: RequestInit) => Response) =>
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/rate-limit-reset-credits/consume")) {
        return consume
          ? consume(init ?? {})
          : new Response("", { status: 500 });
      }
      if (url.endsWith("/rate-limit-reset-credits")) {
        return new Response(JSON.stringify(codexResets));
      }
      if (url.includes("chatgpt.com")) {
        return new Response(JSON.stringify(codexUsage));
      }
      return new Response(JSON.stringify(claudeUtilization));
    });

  it("reads each workload login and rejects reset after account replacement", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "workload-usage-"));
    try {
      const homes = [path.join(root, "first"), path.join(root, "second")];
      const writeLogin = async (home: string, account: string) => {
        await mkdir(path.join(home, ".codex"), { recursive: true });
        await writeFile(
          path.join(home, ".codex/auth.json"),
          JSON.stringify({
            tokens: { access_token: `fixture-${account}`, account_id: account },
          })
        );
      };
      await Promise.all(
        homes.map((home, index) => writeLogin(home, `account-${index}`))
      );
      const fetchUsage = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/consume"))
          return Response.json({ code: "ok", windows_reset: 1 });
        const account = new Headers(init?.headers).get("ChatGPT-Account-Id");
        if (url.endsWith("/usage"))
          return Response.json({
            ...codexUsage,
            plan_type: account === "account-0" ? "pro" : "plus",
          });
        return Response.json(codexResets);
      });
      const scoped = (homeDir: string) => ({
        homeDir,
        env: {},
        platform: "linux" as const,
        fetchUsage: fetchUsage as unknown as typeof fetch,
      });
      const [first, second] = await Promise.all(
        homes.map((home) =>
          loadWorkloadProviderPlans("fixture-secret", scoped(home))
        )
      );
      expect(first.providers[1]?.plan).toBe("Pro");
      expect(second.providers[1]?.plan).toBe("Plus");
      expect(first.codexResetAccount).toBeDefined();
      expect(second.codexResetAccount).toBeDefined();
      expect(first.codexResetAccount).not.toBe(second.codexResetAccount);
      const account = {
        secret: "fixture-secret",
        handle: first.codexResetAccount!,
      };
      await writeLogin(homes[0]!, "replacement");
      await expect(
        consumeCodexLimitReset({ ...scoped(homes[0]!), account })
      ).rejects.toMatchObject({ reason: "account_changed" });
      expect(
        fetchUsage.mock.calls.some(([url]) => url.endsWith("/consume"))
      ).toBe(false);
      const readRollouts = vi.fn(async () => ["/old-account"]);
      const offline = await loadWorkloadProviderPlans("fixture-secret", {
        ...scoped(homes[0]!),
        codexFiles: readRollouts,
        fetchUsage: (async () => {
          throw new Error("offline");
        }) as unknown as typeof fetch,
      });
      expect(offline.codexResetAccount).toBeUndefined();
      expect(offline.providers[1]).toMatchObject({
        windows: [],
        observedAt: null,
      });
      expect(readRollouts).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lists the account's resets, oldest first, beside the live report", async () => {
    const fetchUsage = codexFetch();
    const report = await loadProviderPlans({
      ...codexOptions(codexAuth),
      fetchUsage: fetchUsage as unknown as typeof fetch,
    });
    expect(report.providers[1]?.limitResets).toEqual({
      available: 2,
      applicable: 0,
      oldestExpiresAt: "2026-10-22T21:00:57Z",
      items: [
        {
          id: "RateLimitResetCredit_a",
          title: "Full reset",
          grantedAt: "2026-09-22T21:00:57Z",
          expiresAt: "2026-10-22T21:00:57Z",
        },
        {
          id: "RateLimitResetCredit_b",
          title: "Full reset",
          grantedAt: "2026-09-29T19:12:54Z",
          expiresAt: "2026-10-29T19:12:54Z",
        },
      ],
    });
    // Reading the report never touches the consume endpoint.
    expect(
      fetchUsage.mock.calls.some(([url]) => url.endsWith("/consume"))
    ).toBe(false);
  });

  it("keeps the usage report's own reset count when the list cannot be read", async () => {
    const fetchUsage = vi.fn(async (url: string, _init?: RequestInit) =>
      url.endsWith("/rate-limit-reset-credits")
        ? new Response("", { status: 500 })
        : new Response(
            JSON.stringify(
              url.includes("chatgpt.com") ? codexUsage : claudeUtilization
            )
          )
    );
    const report = await loadProviderPlans({
      ...codexOptions(codexAuth),
      fetchUsage: fetchUsage as unknown as typeof fetch,
    });
    expect(report.providers[1]?.limitResets).toEqual({
      available: 3,
      applicable: 0,
    });
    expect(report.providers[1]?.unavailableReason).toBeUndefined();
  });

  describe("consumeCodexLimitReset", () => {
    it("preserves an explicit request UUID across provider executions", async () => {
      const requestId = "a8b3cda6-7890-4a17-a031-9affc78a1eba";
      const fetchUsage = codexFetch(
        () => new Response(JSON.stringify({ code: "nothing_to_reset" }))
      );
      for (let i = 0; i < 2; i++)
        await consumeCodexLimitReset({
          ...codexOptions(codexAuth),
          requestId,
          fetchUsage: fetchUsage as unknown as typeof fetch,
        });
      expect(fetchUsage).toHaveBeenCalledTimes(2);
      for (const [, init] of fetchUsage.mock.calls as unknown as Array<
        [string, RequestInit]
      >) {
        expect(JSON.parse(String(init.body))).toEqual({
          redeem_request_id: requestId,
        });
      }
    });

    it("posts one redeem with a fresh request id and maps the answer", async () => {
      const fetchUsage = codexFetch(
        () =>
          new Response(
            JSON.stringify({
              code: "ok",
              windows_reset: 1,
              credit: {
                id: "RateLimitResetCredit_a",
                title: "Full reset",
                expires_at: "2026-10-22T21:00:57Z",
              },
            })
          )
      );
      const outcome = await consumeCodexLimitReset({
        ...codexOptions(codexAuth),
        fetchUsage: fetchUsage as unknown as typeof fetch,
      });
      expect(outcome).toEqual({
        code: "ok",
        windowsReset: 1,
        credit: {
          id: "RateLimitResetCredit_a",
          title: "Full reset",
          expiresAt: "2026-10-22T21:00:57Z",
        },
      });
      const consumeCalls = fetchUsage.mock.calls.filter(([url]) =>
        url.endsWith("/consume")
      );
      expect(consumeCalls).toHaveLength(1);
      const [, init] = consumeCalls[0] as unknown as [string, RequestInit];
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("error");
      expect(init.headers).toMatchObject({
        Authorization: "Bearer codex-token",
        "ChatGPT-Account-Id": "account-123",
        "Content-Type": "application/json",
      });
      expect(JSON.parse(String(init.body))).toEqual({
        redeem_request_id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        ),
      });
      // Only the consume endpoint is asked: nothing else is read as a side effect.
      expect(fetchUsage).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["no login", undefined, "not_signed_in"],
      [
        "API key mode",
        JSON.stringify({ auth_mode: "apikey" }),
        "not_signed_in",
      ],
    ])(
      "refuses without a ChatGPT login (%s), asking nothing",
      async (_name, auth, reason) => {
        const fetchUsage = codexFetch();
        await expect(
          consumeCodexLimitReset({
            ...codexOptions(auth),
            fetchUsage: fetchUsage as unknown as typeof fetch,
          })
        ).rejects.toMatchObject({ reason });
        expect(fetchUsage).not.toHaveBeenCalled();
      }
    );

    it("does not claim the credit survived when the request was sent but the answer was lost", async () => {
      // ChatGPT honours the redeem, then the response times out.
      let redeemed = 0;
      const fetchUsage = codexFetch(() => {
        redeemed += 1;
        throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      });
      const error = await consumeCodexLimitReset({
        ...codexOptions(codexAuth),
        fetchUsage: fetchUsage as unknown as typeof fetch,
      }).catch((e: unknown) => e);
      expect(redeemed).toBe(1);
      expect((error as CodexResetError).reason).toBe("request_failed");
      expect((error as Error).message).toMatch(/unknown/i);
      expect((error as Error).message).not.toMatch(/nothing was spent/i);
    });

    it("names a refused request without the token, and asks nothing more", async () => {
      const warn = vi.fn();
      const fetchUsage = codexFetch(() => new Response("", { status: 500 }));
      const error = await consumeCodexLimitReset({
        ...codexOptions(codexAuth),
        fetchUsage: fetchUsage as unknown as typeof fetch,
        log: { warn },
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CodexResetError);
      expect((error as CodexResetError).reason).toBe("http_error");
      expect((error as CodexResetError).message).toMatch(/unknown/i);
      expect((error as CodexResetError).message).not.toMatch(
        /nothing was spent/i
      );
      expect(fetchUsage).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("codex-token");
      expect((error as Error).message).not.toContain("codex-token");
    });
  });

  describe("Antigravity status-line plans", () => {
    it("populates Antigravity plan tier and quota windows without leaking email", async () => {
      const report = await loadProviderPlans({
        now: NOW,
        homeDir: "/nobody",
        env: {},
        platform: "linux",
        read: async () => {
          throw new Error("ENOENT");
        },
        codexFiles: async () => [],
        probeAntigravity: async () => ({
          email: "person@example.com",
          planTier: "Antigravity Starter Quota",
          agentState: "initializing",
          quota: {
            "3p-weekly": {
              remainingFraction: 1,
              resetsAt: null,
            },
            "gemini-weekly": {
              remainingFraction: 0.7315,
              resetsAt: "2026-12-08T20:14:19Z",
            },
            "gemini-5h": {
              remainingFraction: 0.95,
              resetsAt: "2026-12-02T17:00:00Z",
            },
          },
        }),
      });
      const agy = report.providers.find((p) => p.engine === "antigravity");
      expect(agy).toEqual({
        engine: "antigravity",
        plan: "Antigravity Starter Quota",
        observedAt: NOW.toISOString(),
        source: "live",
        windows: [
          {
            id: "gemini-5h",
            label: "Gemini 5-hour",
            usedPercent: 5,
            resetsAt: "2026-12-02T17:00:00Z",
          },
          {
            id: "gemini-weekly",
            label: "Gemini weekly",
            usedPercent: 26.8,
            resetsAt: "2026-12-08T20:14:19Z",
          },
          {
            id: "3p-weekly",
            label: "3rd-party weekly",
            usedPercent: 0,
            resetsAt: null,
          },
        ],
      });
      expect(JSON.stringify(agy)).not.toContain("person@example.com");
    });

    it("clears previous account windows on sign-out and updates on account change", async () => {
      let state: "accountA" | "signedOut" | "accountB" = "accountA";
      const reporterNoCache = createProviderPlansReporter(
        {
          homeDir: "/nobody",
          env: {},
          platform: "linux",
          antigravityBin: "agy",
          read: async () => {
            throw new Error("ENOENT");
          },
          codexFiles: async () => [],
          probeAntigravity: async (): ReturnType<AntigravityProbe> => {
            if (state === "signedOut") {
              return {
                email: null,
                planTier: null,
                agentState: "authenticating",
                quota: {},
              };
            }
            return {
              email: state === "accountA" ? "a@example.com" : "b@example.com",
              planTier: state === "accountA" ? "Starter" : "Pro",
              agentState: "initializing",
              quota: {
                "gemini-weekly": {
                  remainingFraction: state === "accountA" ? 0.8 : 0.4,
                  resetsAt: "2026-12-08T20:14:19Z",
                },
              },
            };
          },
        },
        0
      );
      state = "accountA";
      expect(
        (await reporterNoCache()).providers.find(
          (p) => p.engine === "antigravity"
        )?.windows[0]?.usedPercent
      ).toBe(20);

      state = "signedOut";
      const afterSignOut = (await reporterNoCache()).providers.find(
        (p) => p.engine === "antigravity"
      );
      expect(afterSignOut?.windows).toEqual([]);
      expect(afterSignOut?.unavailableReason).toMatch(/not signed in/i);

      state = "accountB";
      const afterSwitch = (await reporterNoCache()).providers.find(
        (p) => p.engine === "antigravity"
      );
      expect(afterSwitch?.plan).toBe("Pro");
      expect(afterSwitch?.windows[0]?.usedPercent).toBe(60);
    });

    it.each([
      { signedIn: true, keeps: true },
      { signedIn: null, keeps: true },
      { signedIn: false, keeps: false },
    ])(
      "asks the engine before reading a slow start as signed out (engine says $signedIn)",
      async ({ signedIn, keeps }) => {
        let starting = false;
        const antigravitySignedIn = vi.fn(async () => signedIn);
        const reporter = createProviderPlansReporter(
          {
            homeDir: "/nobody",
            env: {},
            platform: "linux",
            antigravityBin: "agy",
            read: async () => {
              throw new Error("ENOENT");
            },
            codexFiles: async () => [],
            antigravitySignedIn,
            probeAntigravity: async (): ReturnType<AntigravityProbe> =>
              starting
                ? {
                    email: null,
                    planTier: null,
                    agentState: "authenticating",
                    quota: {},
                  }
                : {
                    email: "a@example.com",
                    planTier: "Pro",
                    agentState: "initializing",
                    quota: {
                      "gemini-5h": {
                        remainingFraction: 0.75,
                        resetsAt: "2026-12-08T20:14:19Z",
                      },
                    },
                  },
          },
          0
        );
        await reporter();
        expect(antigravitySignedIn).not.toHaveBeenCalled();
        starting = true;
        const agy = (await reporter()).providers.find(
          (p) => p.engine === "antigravity"
        );
        expect(antigravitySignedIn).toHaveBeenCalledTimes(1);
        if (keeps) {
          expect(agy?.unavailableReason).not.toMatch(/not signed in/i);
          expect(agy?.windows[0]?.usedPercent).toBe(25);
          expect(reporter.antigravityStatus()?.email).toBe("a@example.com");
        } else {
          expect(agy?.unavailableReason).toMatch(/not signed in/i);
          expect(agy?.windows).toEqual([]);
        }
      }
    );

    it("preserves cached Antigravity windows when a probe times out or fails", async () => {
      let fail = false;
      const probe = vi.fn(async () =>
        fail
          ? null
          : {
              email: "a@example.com",
              planTier: "Pro",
              agentState: "initializing",
              quota: {
                "gemini-weekly": {
                  remainingFraction: 0.75,
                  resetsAt: "2026-12-08T20:14:19Z",
                },
              },
            }
      );
      const reporter = createProviderPlansReporter(
        {
          homeDir: "/nobody",
          env: {},
          platform: "linux",
          antigravityBin: "agy",
          read: async () => {
            throw new Error("ENOENT");
          },
          codexFiles: async () => [],
          probeAntigravity: probe,
        },
        0
      );
      const first = (await reporter()).providers.find(
        (p) => p.engine === "antigravity"
      );
      expect(first?.windows[0]?.usedPercent).toBe(25);

      fail = true;
      const second = (await reporter()).providers.find(
        (p) => p.engine === "antigravity"
      );
      expect(second?.windows[0]?.usedPercent).toBe(25);
      expect(second?.unavailableReason).toMatch(/Could not refresh/);
    });

    it("never spawns agy when Antigravity is disabled or binary is missing", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(NOW);
        let enabled = false;
        const probe = vi.fn(async () => ({
          email: "a@example.com",
          planTier: "Pro",
          agentState: "initializing",
          quota: {
            "gemini-weekly": {
              remainingFraction: 0.7,
              resetsAt: "2026-12-08T20:14:19Z",
            },
          },
        }));
        const reporter = createProviderPlansReporter({
          homeDir: "/nobody",
          env: {},
          platform: "linux",
          antigravityBin: "agy",
          antigravityEnabled: () => enabled,
          read: async () => {
            throw new Error("ENOENT");
          },
          codexFiles: async () => [],
          probeAntigravity: probe,
        });

        const disabled = (
          await reporter({ force: true, refreshAntigravity: true })
        ).providers.find((p) => p.engine === "antigravity");
        expect(probe).not.toHaveBeenCalled();
        expect(disabled?.windows).toEqual([]);
        expect(disabled?.unavailableReason).toMatch(/not enabled/i);

        enabled = true;
        vi.setSystemTime(new Date(NOW.valueOf() + 6_000));
        const enabledReport = (
          await reporter({ force: true, refreshAntigravity: true })
        ).providers.find((p) => p.engine === "antigravity");
        expect(probe).toHaveBeenCalledTimes(1);
        expect(enabledReport?.windows[0]?.usedPercent).toBe(30);

        // Disabling later clears cached windows and never spawns agy again.
        enabled = false;
        vi.setSystemTime(new Date(NOW.valueOf() + 12_000));
        const reDisabled = (
          await reporter({ force: true, refreshAntigravity: true })
        ).providers.find((p) => p.engine === "antigravity");
        expect(probe).toHaveBeenCalledTimes(1);
        expect(reDisabled?.windows).toEqual([]);
        expect(reDisabled?.unavailableReason).toMatch(/not enabled/i);
      } finally {
        vi.useRealTimers();
      }
    });

    it("caches Antigravity separately for 15 minutes across repeated force/tick calls and refreshes in background when stale", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(NOW);
        let usedPct = 0.8;
        let resolveBackground: (() => void) | null = null;
        let call = 0;
        const probe = vi.fn(async () => {
          call += 1;
          if (call === 2) {
            await new Promise<void>((r) => {
              resolveBackground = r;
            });
          }
          return {
            email: "a@example.com",
            planTier: "Pro",
            agentState: "initializing",
            quota: {
              "gemini-weekly": {
                remainingFraction: usedPct,
                resetsAt: "2026-12-08T20:14:19Z",
              },
            },
          };
        });
        const backgroundEvents: number[] = [];
        const reporter = createProviderPlansReporter({
          homeDir: "/nobody",
          env: {},
          platform: "linux",
          antigravityBin: "agy",
          read: async () => {
            throw new Error("ENOENT");
          },
          codexFiles: async () => [],
          probeAntigravity: probe,
          onBackgroundReport: (report) => {
            const pct = report.providers.find((p) => p.engine === "antigravity")
              ?.windows[0]?.usedPercent;
            if (typeof pct === "number") backgroundEvents.push(pct);
          },
        });

        // Initial load probes once.
        const first = (await reporter()).providers.find(
          (p) => p.engine === "antigravity"
        );
        expect(first?.windows[0]?.usedPercent).toBe(20);
        expect(probe).toHaveBeenCalledTimes(1);

        // Repeated calls (including get_usage force=true after 60s cacheMs) inside 15m do not spawn agy.
        vi.setSystemTime(new Date(NOW.valueOf() + 2 * 60_000));
        await reporter({ force: true });
        vi.setSystemTime(new Date(NOW.valueOf() + 5 * 60_000));
        await reporter();
        vi.setSystemTime(new Date(NOW.valueOf() + 10 * 60_000));
        await reporter({ force: true });
        expect(probe).toHaveBeenCalledTimes(1);

        // Explicit UI refresh is rate-limited for 60s when a recent probe ran; once past 60s from attempt...
        // Advance past 15m TTL: immediately returns last good value with its original observedAt, refreshes in background.
        usedPct = 0.5;
        vi.setSystemTime(new Date(NOW.valueOf() + 16 * 60_000));
        const staleServed = (await reporter()).providers.find(
          (p) => p.engine === "antigravity"
        );
        expect(staleServed?.windows[0]?.usedPercent).toBe(20);
        expect(staleServed?.observedAt).toBe(NOW.toISOString());
        expect(probe).toHaveBeenCalledTimes(2);
        expect(backgroundEvents).toEqual([]);

        // Background probe completes and updates cache & listeners.
        resolveBackground!();
        await vi.waitFor(() => expect(backgroundEvents).toEqual([50]));

        // Explicit UI refresh works once past 60s floor and rejects within 60s floor.
        usedPct = 0.35;
        vi.setSystemTime(new Date(NOW.valueOf() + 16 * 60_000 + 20_000));
        const rateLimited = (
          await reporter({ force: true, refreshAntigravity: true })
        ).providers.find((p) => p.engine === "antigravity");
        expect(rateLimited?.windows[0]?.usedPercent).toBe(50);
        expect(probe).toHaveBeenCalledTimes(2);

        vi.setSystemTime(new Date(NOW.valueOf() + 17 * 60_000 + 5_000));
        const explicitRefreshed = (
          await reporter({ force: true, refreshAntigravity: true })
        ).providers.find((p) => p.engine === "antigravity");
        expect(explicitRefreshed?.windows[0]?.usedPercent).toBe(65);
        expect(probe).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not delay Claude and Codex results when agy hangs", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(NOW);
        const fetchUsage = vi.fn(
          async () => new Response(JSON.stringify(claudeUtilization))
        );
        const filesMap: Record<string, string> = {
          "/home/.claude/.credentials.json": JSON.stringify({
            claudeAiOauth: {
              accessToken: "tok",
              expiresAt: NOW.valueOf() + 60_000,
            },
          }),
        };
        const reporter = createProviderPlansReporter({
          homeDir: "/home",
          env: {},
          platform: "linux",
          antigravityBin: "agy",
          antigravityBudgetMs: 1_000,
          read: async (file) => {
            if (file in filesMap) return filesMap[file]!;
            throw new Error("ENOENT");
          },
          fetchUsage: fetchUsage as unknown as typeof fetch,
          codexFiles: async () => ["/r"],
          readTail: async () => codexLine("2026-09-24T11:00:00Z", 35, 10),
          probeAntigravity: () => new Promise(() => {}),
        });

        let resolved = false;
        const pendingReport = reporter().then((r) => {
          resolved = true;
          return r;
        });
        await vi.advanceTimersByTimeAsync(999);
        expect(resolved).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        const report = await pendingReport;
        expect(report.providers[0]?.windows[0]?.usedPercent).toBe(42);
        expect(report.providers[1]?.windows[0]?.usedPercent).toBe(35);
        expect(report.providers[2]?.checking).toBe(true);
        expect(report.providers[2]?.unavailableReason).toMatch(/Checking/);
      } finally {
        vi.useRealTimers();
      }
    });

    it("returns a neutral checking state on first open while agy exceeds budget, then swaps in live data on settle", async () => {
      let resolveProbe:
        | ((value: {
            email: string;
            planTier: string;
            agentState: string;
            quota: Record<
              string,
              { remainingFraction: number; resetsAt: string | null }
            >;
          }) => void)
        | null = null;
      const updates: number[] = [];
      const reporter = createProviderPlansReporter({
        homeDir: "/nobody",
        env: {},
        platform: "linux",
        antigravityBin: "agy",
        antigravityBudgetMs: 20,
        read: async () => {
          throw new Error("ENOENT");
        },
        codexFiles: async () => [],
        probeAntigravity: () =>
          new Promise((resolve) => {
            resolveProbe = resolve;
          }),
        onBackgroundReport: (report) => {
          const pct = report.providers.find((p) => p.engine === "antigravity")
            ?.windows[0]?.usedPercent;
          if (typeof pct === "number") updates.push(pct);
        },
      });

      const initial = (await reporter()).providers.find(
        (p) => p.engine === "antigravity"
      );
      expect(initial?.checking).toBe(true);
      expect(initial?.unavailableReason).toMatch(/Checking/);
      expect(reporter.antigravityStatus()).toBeNull();

      resolveProbe!({
        email: "person@example.com",
        planTier: "Google AI Pro",
        agentState: "initializing",
        quota: {
          "gemini-weekly": {
            remainingFraction: 0.72,
            resetsAt: "2026-12-08T20:14:19Z",
          },
        },
      });
      await vi.waitFor(() => expect(updates).toEqual([28]));

      const settled = (await reporter()).providers.find(
        (p) => p.engine === "antigravity"
      );
      expect(settled?.checking).toBeUndefined();
      expect(settled?.unavailableReason).toBeUndefined();
      expect(settled?.windows[0]?.usedPercent).toBe(28);
      expect(reporter.antigravityStatus()?.email).toBe("person@example.com");
    });

    it("substitutes settled Antigravity data if agy finishes while Claude/Codex are still loading", async () => {
      let releaseClaude: (() => void) | null = null;
      let releaseAgy:
        | ((value: {
            email: string;
            planTier: string;
            agentState: string;
            quota: Record<
              string,
              { remainingFraction: number; resetsAt: string | null }
            >;
          }) => void)
        | null = null;
      const reporter = createProviderPlansReporter({
        homeDir: "/home",
        env: {},
        platform: "linux",
        antigravityBin: "agy",
        antigravityBudgetMs: 15,
        read: async (file) => {
          if (file.endsWith(".credentials.json")) {
            return JSON.stringify({
              claudeAiOauth: {
                accessToken: "tok",
                expiresAt: Date.now() + 60_000,
              },
            });
          }
          throw new Error("ENOENT");
        },
        fetchUsage: (async () => {
          await new Promise<void>((resolve) => {
            releaseClaude = resolve;
          });
          return new Response(JSON.stringify(claudeUtilization));
        }) as unknown as typeof fetch,
        codexFiles: async () => [],
        probeAntigravity: () =>
          new Promise((resolve) => {
            releaseAgy = resolve;
          }),
      });

      const pending = reporter();
      await vi.waitFor(() => {
        expect(releaseClaude).not.toBeNull();
        expect(releaseAgy).not.toBeNull();
      });
      // Let Antigravity's short budget expire first, then settle Antigravity before Claude finishes.
      await new Promise((resolve) => setTimeout(resolve, 30));
      releaseAgy!({
        email: "person@example.com",
        planTier: "Google AI Pro",
        agentState: "initializing",
        quota: {
          "gemini-weekly": {
            remainingFraction: 0.65,
            resetsAt: "2026-12-08T20:14:19Z",
          },
        },
      });
      await vi.waitFor(() =>
        expect(reporter.antigravityStatus()?.email).toBe("person@example.com")
      );
      releaseClaude!();

      const report = await pending;
      const agy = report.providers.find((p) => p.engine === "antigravity");
      expect(agy?.checking).toBeUndefined();
      expect(agy?.unavailableReason).toBeUndefined();
      expect(agy?.windows[0]?.usedPercent).toBe(35);
    });

    it("preserves Claude's last good windows when Claude is not signed in", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(NOW);
        let claudeSignedIn = true;
        const fetchUsage = vi.fn(
          async () => new Response(JSON.stringify(claudeUtilization))
        );
        const reporter = createProviderPlansReporter({
          homeDir: "/home",
          env: {},
          platform: "linux",
          antigravityBin: null,
          read: async (file) => {
            if (claudeSignedIn && file.endsWith(".credentials.json")) {
              return JSON.stringify({
                claudeAiOauth: {
                  accessToken: "tok",
                  expiresAt: NOW.valueOf() + 60_000,
                },
              });
            }
            throw new Error("ENOENT");
          },
          fetchUsage: fetchUsage as unknown as typeof fetch,
          codexFiles: async () => [],
        });

        const first = await reporter();
        expect(first.providers[0]?.windows.map((w) => w.usedPercent)).toEqual([
          42, 7,
        ]);

        claudeSignedIn = false;
        vi.setSystemTime(new Date(NOW.valueOf() + 61_000));
        const second = await reporter({ force: true });
        expect(second.providers[0]?.windows.map((w) => w.usedPercent)).toEqual([
          42, 7,
        ]);
        expect(second.providers[0]?.observedAt).toBe(NOW.toISOString());
        expect(second.providers[0]?.unavailableReason).toMatch(
          /not signed in with a subscription/
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

it("discards a late pre-sign-in Antigravity probe and keeps the new account", async () => {
  let finishOld!: (value: any) => void;
  const old = new Promise<any>((resolve) => {
    finishOld = resolve;
  });
  const status = {
    email: "new@example.test",
    planTier: "Pro",
    agentState: "initializing",
    quota: { weekly: { remainingFraction: 0.8, resetsAt: null } },
  };
  const probe = vi
    .fn()
    .mockImplementationOnce(() => old)
    .mockResolvedValue(status);
  const reporter = createProviderPlansReporter({
    env: {},
    homeDir: "/missing",
    platform: "linux",
    antigravityBin: "fixture",
    read: async () => {
      throw new Error("missing");
    },
    codexFiles: async () => [],
    probeAntigravity: probe,
    antigravityBudgetMs: 1000,
  });
  const listener = vi.fn();
  reporter.onReport(listener);
  const oldReport = reporter();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
  reporter.invalidateAntigravity();
  await reporter();
  expect(probe).toHaveBeenCalledTimes(2);
  finishOld({ agentState: "authenticating", quota: {} });
  const notified = listener.mock.calls.length;
  await oldReport;
  expect(listener).toHaveBeenCalledTimes(notified);
  expect(reporter.antigravityStatus()?.email).toBe("new@example.test");
  expect(
    (await reporter()).providers.find((p) => p.engine === "antigravity")
      ?.windows[0]?.usedPercent
  ).toBe(20);
});

// Caller cadences formerly exercised through app services; caching belongs to the runner.
it.each([
  { name: "watch ticks", offsets: [2, 5, 9, 14], force: false },
  { name: "get_usage force calls", offsets: [3, 8], force: true },
])(
  "retains Antigravity's probe TTL across $name",
  async ({ offsets, force }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.parse("2026-12-02T22:00:00Z");
      vi.setSystemTime(start);
      const probe = vi.fn(async () => ({
        email: "fixture@example.test",
        planTier: "Pro",
        agentState: "initializing",
        quota: {
          "gemini-weekly": {
            remainingFraction: 0.7,
            resetsAt: "2026-12-09T22:00:00Z",
          },
        },
      }));
      const reporter = createProviderPlansReporter({
        homeDir: "/nobody",
        env: {},
        platform: "linux",
        antigravityBin: "agy",
        read: async () => {
          throw new Error("ENOENT");
        },
        codexFiles: async () => [],
        probeAntigravity: probe,
      });
      await reporter();
      for (const minutes of offsets) {
        vi.setSystemTime(start + minutes * 60_000);
        await reporter({ force });
      }
      expect(probe).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  }
);
