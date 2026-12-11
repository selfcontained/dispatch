import "./setup-runner-identity.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ProviderPlansResponse } from "@dispatch/shared";
import { createDispatchMcpServer } from "../src/shared/mcp/server.js";
import { summarizeUsage } from "../src/shared/mcp/usage-tools.js";
import {
  forgetLearnedAgentModels,
  setLearnedAgentModels,
} from "../src/shared/agent-models.js";

const report: ProviderPlansResponse = {
  checkedAt: "2026-09-24T12:00:00Z",
  providers: [
    {
      engine: "claude",
      plan: "Max",
      observedAt: "2026-09-24T11:55:00Z",
      windows: [
        {
          id: "session",
          label: "5-hour",
          usedPercent: 100,
          resetsAt: "2026-09-24T13:00:00Z",
        },
        {
          id: "weekly_scoped:Sonnet",
          label: "Sonnet weekly",
          usedPercent: 23,
          resetsAt: null,
        },
      ],
      spend: { used: 12, limit: 10, currency: "USD" },
      unavailableReason: "Refresh failed; cached report.",
    },
  ],
};

afterEach(forgetLearnedAgentModels);

async function withClient(
  context: Parameters<typeof createDispatchMcpServer>[0],
  run: (client: Client) => Promise<void>
) {
  const server = await createDispatchMcpServer(context);
  const client = new Client({ name: "usage-test", version: "1" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

const base = {
  agent: { id: "test", cwd: "/tmp" },
  repoRoot: null,
  worktreeRoot: null,
};

describe("get_usage", () => {
  it.each([false, true])(
    "is callable by agents and jobs (job=%s), preserving quota scope and freshness",
    async (job) => {
      setLearnedAgentModels("claude", [
        { id: "custom-model", label: "Learned model" },
      ]);
      const providerPlans = vi.fn(async () => report);
      await withClient(
        { ...base, providerPlans, ...(job ? { jobTools: {} as never } : {}) },
        async (client) => {
          const result = await client.callTool({
            name: "get_usage",
            arguments: { force: true },
          });
          expect(result.isError).not.toBe(true);
          expect(providerPlans).toHaveBeenCalledWith({ force: true });
          expect(result.structuredContent).toMatchObject({
            checkedAt: report.checkedAt,
            suggestedType: null,
            summary:
              "Every reported type is low or exhausted; codex, opencode, antigravity do not report usage. Tell the user before launching. " +
              "claude: 0% headroom (exhausted); codex: unknown; opencode: unknown; antigravity: unknown.",
            providers: [
              {
                type: "claude",
                status: "exhausted",
                headroomPercent: 0,
                models: [{ id: "custom-model" }],
                observedAt: report.providers[0]!.observedAt,
                unavailableReason: "Refresh failed; cached report.",
                windows: [
                  { id: "session", remainingPercent: 0 },
                  { id: "weekly_scoped:Sonnet", remainingPercent: 77 },
                ],
                spend: { remaining: 0, currency: "USD" },
              },
              {
                type: "codex",
                status: "unknown",
                headroomPercent: null,
                observedAt: null,
                windows: [],
                unavailableReason: "No usage report available.",
              },
              {
                type: "opencode",
                status: "unknown",
                headroomPercent: null,
                models: [],
                observedAt: null,
                windows: [],
                unavailableReason:
                  "OpenCode ACP reports session usage, but does not expose provider subscription limits.",
              },
              {
                type: "antigravity",
                status: "unknown",
                unavailableReason: "No usage report available.",
              },
            ],
          });
        }
      );
    }
  );

  it("filters types and rejects unsupported inputs", async () => {
    const providerPlans = vi.fn(async () => report);
    await withClient({ ...base, providerPlans }, async (client) => {
      const result = await client.callTool({
        name: "get_usage",
        arguments: { type: "codex" },
      });
      expect(result.structuredContent!.providers as unknown[]).toHaveLength(1);
      expect(result.structuredContent).toMatchObject({
        providers: [{ type: "codex" }],
      });
      const invalid = await client.callTool({
        name: "get_usage",
        arguments: { type: "unknown" },
      });
      expect(invalid.isError).toBe(true);
      expect(providerPlans).toHaveBeenCalledTimes(1);
    });
  });

  it("reports Antigravity subscription windows and headroom in get_usage", async () => {
    const withAgy: ProviderPlansResponse = {
      checkedAt: "2026-12-02T22:00:00Z",
      providers: [
        {
          engine: "antigravity",
          plan: "Google AI Pro",
          observedAt: "2026-12-02T22:00:00Z",
          source: "live",
          windows: [
            {
              id: "gemini-5h",
              label: "Gemini 5-hour",
              usedPercent: 5,
              resetsAt: "2026-12-03T03:00:00Z",
            },
            {
              id: "gemini-weekly",
              label: "Gemini weekly",
              usedPercent: 2,
              resetsAt: "2026-12-09T22:00:00Z",
            },
          ],
        },
      ],
    };
    const providerPlans = vi.fn(async () => withAgy);
    await withClient({ ...base, providerPlans }, async (client) => {
      const result = await client.callTool({
        name: "get_usage",
        arguments: { type: "antigravity" },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        suggestedType: null,
        summary:
          "Every reported type has headroom; any is fine. antigravity: 95% headroom (ok).",
        providers: [
          {
            type: "antigravity",
            plan: "Google AI Pro",
            status: "ok",
            headroomPercent: 95,
            source: "live",
            windows: [
              { id: "gemini-5h", remainingPercent: 95 },
              { id: "gemini-weekly", remainingPercent: 98 },
            ],
          },
        ],
      });
    });

    const fractionalAgy: ProviderPlansResponse = {
      checkedAt: report.checkedAt,
      providers: [
        {
          engine: "antigravity",
          plan: "Google AI Pro",
          observedAt: report.providers[0]!.observedAt,
          source: "live",
          windows: [
            {
              id: "gemini-5h",
              label: "Gemini 5-hour",
              usedPercent: 80.1,
              resetsAt: "2026-12-03T05:00:00Z",
            },
            {
              id: "gemini-weekly",
              label: "Gemini weekly",
              usedPercent: 89.9,
              resetsAt: "2026-12-09T22:00:00Z",
            },
          ],
        },
      ],
    };
    await withClient(
      { ...base, providerPlans: vi.fn(async () => fractionalAgy) },
      async (client) => {
        const result = await client.callTool({
          name: "get_usage",
          arguments: { type: "antigravity" },
        });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          summary:
            "Every reported type is low or exhausted. Tell the user before launching. antigravity: 10.1% headroom (low).",
          providers: [
            {
              type: "antigravity",
              headroomPercent: 10.1,
              windows: [
                { id: "gemini-5h", remainingPercent: 19.9 },
                { id: "gemini-weekly", remainingPercent: 10.1 },
              ],
            },
          ],
        });
      }
    );
  });

  it("returns provider failures as tool errors", async () => {
    await withClient(
      {
        ...base,
        providerPlans: async () => {
          throw new Error("Usage unavailable");
        },
      },
      async (client) => {
        const result = await client.callTool({
          name: "get_usage",
          arguments: {},
        });
        expect(result.isError).toBe(true);
      }
    );
  });

  /** Claude's weekly window is nearly spent; Codex is barely touched. */
  const lowClaude: ProviderPlansResponse = {
    checkedAt: report.checkedAt,
    providers: [
      {
        engine: "claude",
        plan: "Max",
        observedAt: report.providers[0]!.observedAt,
        windows: [
          { id: "session", label: "5-hour", usedPercent: 40, resetsAt: null },
          { id: "weekly", label: "Weekly", usedPercent: 88, resetsAt: null },
        ],
      },
      {
        engine: "codex",
        plan: "Plus",
        observedAt: report.providers[0]!.observedAt,
        windows: [
          { id: "primary", label: "5-hour", usedPercent: 10, resetsAt: null },
        ],
      },
    ],
  };

  it("never suggests a type that is disabled in settings", async () => {
    await withClient(
      {
        ...base,
        providerPlans: async () => lowClaude,
        enabledAgentTypes: async () => ["claude", "opencode"],
      },
      async (client) => {
        const result = await client.callTool({
          name: "get_usage",
          arguments: {},
        });
        expect(result.structuredContent).toMatchObject({
          suggestedType: null,
          summary:
            "Every reported type is low or exhausted; opencode does not report usage. Tell the user before launching. " +
            "claude: 12% headroom (low); codex: 90% headroom (ok), disabled in settings; opencode: unknown; antigravity: unknown, disabled in settings.",
          providers: [
            { type: "claude", enabled: true, status: "low" },
            {
              type: "codex",
              enabled: false,
              status: "ok",
              headroomPercent: 90,
            },
            { type: "opencode", enabled: true, status: "unknown" },
            { type: "antigravity", enabled: false, status: "unknown" },
          ],
        });
      }
    );
  });

  it("suggests the type with headroom when the parent's is running low", async () => {
    const providerPlans = vi.fn(async () => lowClaude);
    await withClient({ ...base, providerPlans }, async (client) => {
      const result = await client.callTool({
        name: "get_usage",
        arguments: {},
      });
      expect(result.structuredContent).toMatchObject({
        suggestedType: "codex",
        summary:
          "Prefer codex: claude is low. " +
          "claude: 12% headroom (low); codex: 90% headroom (ok); opencode: unknown; antigravity: unknown.",
        providers: [
          { type: "claude", status: "low", headroomPercent: 12 },
          { type: "codex", status: "ok", headroomPercent: 90 },
          { type: "opencode", status: "unknown" },
          { type: "antigravity", status: "unknown" },
        ],
      });
    });
  });

  it("rates models apart when a window is model-scoped (Fable weekly spent, weekly open)", async () => {
    const fableSpent: ProviderPlansResponse = {
      checkedAt: report.checkedAt,
      providers: [
        {
          engine: "claude",
          plan: "Max",
          observedAt: report.checkedAt,
          windows: [
            { id: "session", label: "5-hour", usedPercent: 10, resetsAt: null },
            {
              id: "weekly_all",
              label: "Weekly",
              usedPercent: 67,
              resetsAt: null,
            },
            {
              id: "weekly_scoped:Fable",
              label: "Fable weekly",
              usedPercent: 100,
              resetsAt: "2026-09-25T00:00:00Z",
            },
          ],
        },
        {
          engine: "codex",
          plan: "Pro",
          observedAt: report.checkedAt,
          windows: [
            { id: "primary", label: "5-hour", usedPercent: 92, resetsAt: null },
          ],
        },
      ],
    };
    setLearnedAgentModels("claude", [
      { id: "opus", label: "Opus" },
      { id: "claude-fable-5-2", label: "Fable 5.2" },
    ]);
    await withClient(
      { ...base, providerPlans: vi.fn(async () => fableSpent) },
      async (client) => {
        const result = await client.callTool({
          name: "get_usage",
          arguments: {},
        });
        expect(result.structuredContent).toMatchObject({
          suggestedType: "claude",
          summary:
            "Prefer claude: codex is low. " +
            "claude: 33% headroom (ok; claude-fable-5-2 exhausted); codex: 8% headroom (low); opencode: unknown; antigravity: unknown.",
          providers: [
            {
              type: "claude",
              status: "ok",
              headroomPercent: 33,
              models: [
                { id: "opus", status: "ok", headroomPercent: 33 },
                {
                  id: "claude-fable-5-2",
                  status: "exhausted",
                  headroomPercent: 0,
                },
              ],
            },
            { type: "codex", status: "low", headroomPercent: 8 },
            { type: "opencode" },
            { type: "antigravity" },
          ],
        });
      }
    );
  });

  it("rates the default alias against every model-scoped window and says to pick an ok model", async () => {
    const opusSpent: ProviderPlansResponse = {
      checkedAt: report.checkedAt,
      providers: [
        {
          engine: "claude",
          plan: "Max",
          observedAt: report.checkedAt,
          windows: [
            {
              id: "weekly_all",
              label: "Weekly",
              usedPercent: 40,
              resetsAt: null,
            },
            {
              id: "weekly_scoped:Opus",
              label: "Opus weekly",
              usedPercent: 100,
              resetsAt: null,
            },
          ],
        },
      ],
    };
    setLearnedAgentModels("claude", [
      { id: "default", label: "Default (recommended)" },
      { id: "sonnet", label: "Sonnet" },
    ]);
    await withClient(
      { ...base, providerPlans: vi.fn(async () => opusSpent) },
      async (client) => {
        const result = await client.callTool({
          name: "get_usage",
          arguments: { type: "claude" },
        });
        expect(result.structuredContent).toMatchObject({
          summary:
            "Every reported type has headroom, but some models are low or spent: pass a model whose status is ok as model. claude: 60% headroom (ok; default exhausted).",
          providers: [
            {
              status: "ok",
              models: [
                { id: "default", status: "exhausted" },
                { id: "sonnet", status: "ok", headroomPercent: 60 },
              ],
            },
          ],
        });
      }
    );
  });

  it("is exhausted only when no model has headroom", async () => {
    const allSpent: ProviderPlansResponse = {
      checkedAt: report.checkedAt,
      providers: [
        {
          engine: "claude",
          plan: "Max",
          observedAt: report.checkedAt,
          windows: [
            {
              id: "weekly_all",
              label: "Weekly",
              usedPercent: 50,
              resetsAt: null,
            },
            {
              id: "weekly_scoped:Fable",
              label: "Fable weekly",
              usedPercent: 100,
              resetsAt: null,
            },
          ],
        },
      ],
    };
    setLearnedAgentModels("claude", [{ id: "fable", label: "Fable" }]);
    await withClient(
      { ...base, providerPlans: vi.fn(async () => allSpent) },
      async (client) => {
        const result = await client.callTool({
          name: "get_usage",
          arguments: { type: "claude" },
        });
        expect(result.structuredContent).toMatchObject({
          providers: [
            {
              type: "claude",
              status: "exhausted",
              headroomPercent: 0,
              models: [{ id: "fable", status: "exhausted" }],
            },
          ],
        });
      }
    );
  });

  it("keeps zero headroom low when credits remain and the provider says the limit is not reached", async () => {
    const plans: ProviderPlansResponse = {
      checkedAt: report.checkedAt,
      providers: [
        {
          engine: "codex",
          plan: "Pro",
          observedAt: "2026-09-24T11:55:00Z",
          source: "live",
          windows: [
            {
              id: "primary",
              label: "Weekly",
              usedPercent: 100,
              resetsAt: null,
            },
          ],
          credits: { balance: 62500, unlimited: false },
          limitReached: false,
        },
      ],
    };
    await withClient(
      { ...base, providerPlans: async () => plans },
      async (client) => {
        const result = await client.callTool({
          name: "get_usage",
          arguments: { type: "codex" },
        });
        expect(result.structuredContent).toMatchObject({
          providers: [
            {
              status: "low",
              headroomPercent: 0,
              source: "live",
              limitReached: false,
              credits: { balance: 62500, unlimited: false },
            },
          ],
        });
      }
    );
  });

  it("marks a provider-reported limit reached as exhausted even below 100%", async () => {
    const plans: ProviderPlansResponse = {
      checkedAt: report.checkedAt,
      providers: [
        {
          engine: "codex",
          plan: "Pro",
          observedAt: "2026-09-24T11:55:00Z",
          source: "live",
          windows: [
            { id: "primary", label: "Weekly", usedPercent: 40, resetsAt: null },
          ],
          credits: { balance: 62500, unlimited: false },
          limitReached: true,
        },
      ],
    };
    await withClient(
      { ...base, providerPlans: async () => plans },
      async (client) => {
        const result = await client.callTool({
          name: "get_usage",
          arguments: { type: "codex" },
        });
        expect(result.structuredContent).toMatchObject({
          providers: [
            { status: "exhausted", headroomPercent: 60, limitReached: true },
          ],
        });
      }
    );
  });

  it("adds a source-aware caveat for reports older than fifteen minutes", async () => {
    const plans: ProviderPlansResponse = {
      checkedAt: report.checkedAt,
      providers: [
        {
          engine: "codex",
          plan: "Pro",
          observedAt: "2026-09-24T09:00:00Z",
          source: "local",
          windows: [
            { id: "primary", label: "Weekly", usedPercent: 40, resetsAt: null },
          ],
        },
      ],
    };
    await withClient(
      { ...base, providerPlans: async () => plans },
      async (client) => {
        const result = await client.callTool({
          name: "get_usage",
          arguments: { type: "codex" },
        });
        expect(result.structuredContent?.summary as string).toContain(
          "codex's report is 3h old (local report)"
        );
      }
    );
  });

  it("forwards repeated Antigravity force requests to the runner's usage port", async () => {
    const providerPlans = vi.fn(async (_options?: { force?: boolean }) => ({
      checkedAt: "2026-12-02T22:00:00Z",
      providers: [
        {
          engine: "antigravity" as const,
          plan: "Pro",
          observedAt: "2026-12-02T22:00:00Z",
          source: "live" as const,
          windows: [
            {
              id: "gemini-weekly",
              label: "weekly",
              usedPercent: 25,
              resetsAt: "2026-12-09T22:00:00Z",
            },
          ],
        },
      ],
    }));
    await withClient({ ...base, providerPlans }, async (client) => {
      await client.callTool({
        name: "get_usage",
        arguments: { type: "antigravity" },
      });
      await client.callTool({
        name: "get_usage",
        arguments: { type: "antigravity", force: true },
      });
      await client.callTool({
        name: "get_usage",
        arguments: { type: "antigravity", force: true },
      });
    });
    expect(providerPlans.mock.calls.map(([options]) => options)).toEqual([
      { force: undefined },
      { force: true },
      { force: true },
    ]);
  });

  it("does not expose usage on the unscoped endpoint", async () => {
    await withClient(
      { ...base, agent: null, providerPlans: async () => report },
      async (client) => {
        await expect(
          client.callTool({ name: "get_usage", arguments: {} })
        ).rejects.toThrow("Method not found");
      }
    );
  });
});

describe("summarizeUsage", () => {
  it("prefers an open type over one whose limit is reached with more headroom", () => {
    // A spend cap exhausts Codex while its windows still show 90% left.
    expect(
      summarizeUsage([
        { type: "claude", enabled: true, headroomPercent: 30, status: "ok" },
        {
          type: "codex",
          enabled: true,
          headroomPercent: 90,
          status: "exhausted",
        },
      ])
    ).toEqual({
      suggestedType: "claude",
      summary:
        "Prefer claude: codex is exhausted. " +
        "claude: 30% headroom (ok); codex: 90% headroom (exhausted).",
    });
  });
});

describe("usage watch tools", () => {
  const watches = () => ({
    subscribe: vi.fn(async (_agentId: string, input: object) => ({
      watch: { id: "uw_1", ...input },
      created: true,
      matched: false,
      reading: { usable: true, headroomPercent: 40 },
    })),
    list: vi.fn(async () => []),
    unsubscribe: vi.fn(async () => true),
  });

  it("binds subscribe, list and unsubscribe to the calling agent", async () => {
    const usageWatches = watches();
    await withClient(
      { ...base, agent: { id: "caller", cwd: "/tmp" }, usageWatches } as never,
      async (client) => {
        const listed = (await client.listTools()).tools;
        expect(
          listed.find((t) => t.name === "usage_watch")?.inputSchema.properties
            ?.type
        ).toMatchObject({ enum: ["claude", "codex", "antigravity"] });
        const names = listed.map((t) => t.name);
        expect(names).toEqual(
          expect.arrayContaining([
            "usage_watch",
            "usage_watch_list",
            "usage_unwatch",
          ])
        );
        const result = await client.callTool({
          name: "usage_watch",
          arguments: {
            type: "codex",
            comparison: "at_or_below",
            remainingPercent: 10,
          },
        });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          condition: "tightest-window remaining ≤ 10%",
          matched: false,
        });
        await client.callTool({ name: "usage_watch_list", arguments: {} });
        await client.callTool({
          name: "usage_unwatch",
          arguments: { id: "uw_x" },
        });
      }
    );
    expect(usageWatches.subscribe).toHaveBeenCalledWith("caller", {
      type: "codex",
      comparison: "at_or_below",
      remainingPercent: 10,
    });
    expect(usageWatches.list).toHaveBeenCalledWith("caller");
    expect(usageWatches.unsubscribe).toHaveBeenCalledWith("caller", "uw_x");
  });

  it("rejects out-of-range thresholds and unknown comparisons before the service", async () => {
    const usageWatches = watches();
    await withClient({ ...base, usageWatches } as never, async (client) => {
      for (const args of [
        { type: "codex", comparison: "at_or_below", remainingPercent: 101 },
        { type: "codex", comparison: "below", remainingPercent: 10 },
        { type: "gemini", comparison: "at_or_below", remainingPercent: 10 },
      ]) {
        const result = await client.callTool({
          name: "usage_watch",
          arguments: args,
        });
        expect(result.isError).toBe(true);
      }
    });
    expect(usageWatches.subscribe).not.toHaveBeenCalled();
  });
});
