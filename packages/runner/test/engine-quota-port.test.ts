import { expect, it, vi } from "vitest";
import { localEngineWorkload } from "../src/workload/agents/remote/engine-runner-executor.js";
const key = "a8b3cda6-7890-4a17-a031-9affc78a1eba";
it("the host port retains snapshot details and full reset outcomes with fixture transport", async () => {
  const now = new Date("2026-11-24T12:00:00Z");
  const credit = {
    id: "fixture-credit",
    title: "Fixture reset",
    expires_at: "2027-01-01T00:00:00Z",
  };
  const fetchUsage = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          code: "future_provider_code",
          windows_reset: 2,
          credit,
        })
      )
  );
  const host = localEngineWorkload(
    {},
    {
      providerOptions: {
        now,
        antigravityBin: null,
        env: {},
        homeDir: "/fixture",
        platform: "linux",
        read: async (file) => {
          if (file === "/fixture/.codex/auth.json")
            return JSON.stringify({
              auth_mode: "chatgpt",
              tokens: {
                access_token: "fixture-token",
                account_id: "fixture-account",
              },
            });
          if (file === "/fixture/.claude.json")
            return JSON.stringify({
              cachedUsageUtilization: {
                fetchedAtMs: now.valueOf(),
                utilization: {
                  limits: [
                    {
                      kind: "session",
                      percent: 42,
                      severity: "warning",
                      resets_at: "2026-11-24T15:00:00Z",
                    },
                  ],
                },
              },
            });
          throw new Error("fixture absent");
        },
        codexFiles: async () => [],
        fetchUsage: fetchUsage as unknown as typeof fetch,
      },
    }
  );
  try {
    const usage = await host.usage({});
    expect(usage.providers.map(({ engine }) => engine)).toEqual([
      "claude",
      "codex",
      "antigravity",
    ]);
    expect(usage.providers[0]?.windows[0]).toMatchObject({
      id: "session",
      severity: "warning",
      usedPercent: 42,
    });
    expect(
      await host.quotaReset({ engine: "codex", account: "", requestId: key })
    ).toEqual({
      code: "future_provider_code",
      windowsReset: 2,
      credit: {
        id: credit.id,
        title: credit.title,
        expiresAt: credit.expires_at,
      },
    });
    // The transport captures no ambient credentials; the fixture login is the only input.
    expect(fetchUsage).toHaveBeenCalled();
  } finally {
    host.close();
  }
});

it("reads new Codex windows immediately after resetting a warm workload cache", async () => {
  let spent = false;
  const host = localEngineWorkload(
    {},
    {
      providerOptions: {
        env: {},
        homeDir: "/fixture",
        platform: "linux",
        antigravityBin: null,
        read: async (file) => {
          if (file.endsWith("auth.json"))
            return JSON.stringify({
              tokens: { access_token: "fixture", account_id: "fixture" },
            });
          throw new Error("missing");
        },
        codexFiles: async () => [],
        fetchUsage: (async (_url, init) => {
          if (init?.method === "POST") {
            spent = true;
            return new Response(
              JSON.stringify({ code: "ok", windows_reset: 1 })
            );
          }
          return new Response(
            JSON.stringify({
              plan_type: "pro",
              rate_limit: {
                primary_window: {
                  used_percent: spent ? 0 : 95,
                  limit_window_seconds: 18000,
                  reset_at: 2000000000,
                },
              },
              available_count: spent ? 0 : 1,
            })
          );
        }) as typeof fetch,
      },
    }
  );
  try {
    expect(
      (await host.usage({})).providers.find((p) => p.engine === "codex")
        ?.windows[0]?.usedPercent
    ).toBe(95);
    await host.quotaReset({
      engine: "codex",
      account: "fixture",
      requestId: key,
    });
    expect(
      (await host.usage({ force: true })).providers.find(
        (p) => p.engine === "codex"
      )?.windows[0]?.usedPercent
    ).toBe(0);
  } finally {
    host.close();
  }
});
