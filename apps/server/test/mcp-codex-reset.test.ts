import { startPublicRunner } from "./helpers/public-runner.js";
import { createRunnerUsage } from "../src/agents/codex-reset.js";
import { localLaunchSettings } from "../src/agents/acp/launch-env.js";
import { placementForRunner } from "./helpers/runner-host-public.js";
import * as agentModels from "../src/shared/agent-models.js";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createAgentMcpToken,
  createJobMcpToken,
  validateAgentMcpToken,
  validateJobMcpToken,
} from "../src/auth.js";
import {
  registerPluginRoutes,
  runnerPluginChecker,
} from "../src/routes/plugin.js";
import { registerSystemRoutes } from "../src/routes/system.js";
import { createCodexResetCoordinator } from "../src/agents/codex-reset.js";
import { registerMcpRoutes } from "../src/routes/mcp.js";
import { registerAgentUsageRoutes } from "../src/routes/agents/usage-routes.js";
import { registerUsageTools } from "../src/shared/mcp/usage-tools.js";

const key = "a8b3cda6-7890-4a17-a031-9affc78a1eba";
const secret = "isolated-test-only-not-a-production-secret";
const outcome = {
  code: "ok",
  windowsReset: 1,
  credit: { id: "mock-credit", title: "Mock reset", expiresAt: null },
};
const report = {
  checkedAt: "2026-10-28T12:00:00Z",
  providers: [
    {
      engine: "codex" as const,
      plan: "Plus",
      observedAt: null,
      windows: [],
      limitResets: {
        available: 3,
        applicable: 0,
        oldestExpiresAt: "2026-11-07T12:00:00Z",
        items: [
          {
            id: "oldest",
            title: "Reset",
            grantedAt: null,
            expiresAt: "2026-11-07T12:00:00Z",
          },
        ],
      },
    },
  ],
};

const { applicable: _rawCount, ...agentResets } =
  report.providers[0]!.limitResets;
const agentReport = {
  ...report,
  providers: [{ ...report.providers[0]!, limitResets: agentResets }],
};

describe("authenticated Codex reset MCP HTTP transport (mock provider only)", () => {
  it.each(["ok", "nothing_to_reset", "no_credit"])(
    "omits undocumented applicability while preserving %s and reset inventory",
    async (code) => {
      const server = new McpServer({ name: "test", version: "1" });
      const consume = vi.fn(async () => ({ ...outcome, code }));
      const providerPlans = Object.assign(
        vi.fn(async () => report),
        { invalidate: vi.fn() }
      );
      registerUsageTools(server, new Set(["get_usage", "redeem_codex_reset"]), {
        providerPlans,
        redeemCodexReset: createCodexResetCoordinator({
          consume,
          providerPlans,
        }),
      });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "1" });
      await server.connect(b);
      await client.connect(a);
      try {
        const usage = await client.callTool({
          name: "get_usage",
          arguments: { type: "codex" },
        });
        expect(usage.structuredContent).toMatchObject({
          providers: [{ limitResets: agentResets, windows: [] }],
        });
        expect(JSON.stringify(usage)).not.toContain('"applicable"');
        const result = await client.callTool({
          name: "redeem_codex_reset",
          arguments: { idempotencyKey: key },
        });
        expect(result.structuredContent).toEqual({
          outcome: { ...outcome, code },
          error: null,
          usage: agentReport,
          refreshError: null,
        });
        expect(JSON.stringify(result)).not.toContain('"applicable"');
        expect(consume).toHaveBeenCalledExactlyOnceWith(key);
        expect(report.providers[0]!.limitResets.applicable).toBe(0);
      } finally {
        await client.close();
        await server.close();
      }
    }
  );

  it("honors tool allowlists", async () => {
    const server = new McpServer({ name: "test", version: "1" });
    const redeem = vi.fn();
    registerUsageTools(server, new Set(["get_usage"]), {
      redeemCodexReset: redeem,
      providerPlans: async () => report,
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await server.connect(b);
    await client.connect(a);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
        ["get_usage"]
      );
      expect(
        (
          await client.callTool({
            name: "redeem_codex_reset",
            arguments: { idempotencyKey: key },
          })
        ).isError
      ).toBe(true);
      expect(redeem).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("lists/calls through real scoped-token HTTP, shares UI replay, denies wrong scopes and public access", async () => {
    const app = Fastify();
    const home = await mkdtemp(
      path.join(os.tmpdir(), "native-engine-boundary-")
    );
    const mockProvider = Fastify();
    let runner: Awaited<ReturnType<typeof startPublicRunner>> | undefined;
    try {
      const codexBin = path.join(home, "codex");
      await mkdir(path.join(home, ".codex"));
      await writeFile(
        path.join(home, ".codex", "auth.json"),
        JSON.stringify({
          tokens: {
            account_id: "native-fixture-account",
            access_token: "native-fixture-token",
          },
        })
      );
      await writeFile(
        codexBin,
        `#!/bin/sh
cd "$(dirname "$0")"
case "$*" in
  "plugin list --json")
    if test -f installed; then
      echo '{"installed":[{"pluginId":"dispatch@dispatch","version":"1.2.3","enabled":true}]}'
    else
      echo '{"installed":[]}'
    fi ;;
  "plugin marketplace list --json")
    printf '{"marketplaces":[{"name":"dispatch","root":"%s"}]}\n' "$PWD" ;;
  "plugin marketplace upgrade dispatch --json") ;;
  "plugin add dispatch@dispatch") touch installed ;;
  *) exit 2 ;;
esac
`,
        { mode: 0o755 }
      );
      const consume = vi.fn();
      mockProvider.all("/*", async (request) => {
        expect(request.headers.authorization).toBe(
          "Bearer native-fixture-token"
        );
        expect(request.headers["chatgpt-account-id"]).toBe(
          "native-fixture-account"
        );
        const pathname = new URL(request.url, "http://fixture").pathname;
        if (pathname.endsWith("/consume")) {
          consume(
            (request.body as { redeem_request_id: string }).redeem_request_id
          );
          return {
            code: outcome.code,
            windows_reset: outcome.windowsReset,
            credit: { id: outcome.credit.id, title: outcome.credit.title },
          };
        }
        if (pathname.endsWith("/usage"))
          return {
            plan_type: "plus",
            rate_limit: {
              primary_window: {
                used_percent: 25,
                limit_window_seconds: 604800,
              },
            },
          };
        return { available_count: 3, applicable_available_count: 0 };
      });
      const providerOrigin = await mockProvider.listen({
        host: "127.0.0.1",
        port: 0,
      });
      runner = await startPublicRunner({
        env: {
          HOME: home,
          CODEX_HOME: path.join(home, ".codex"),
          PATH: "/usr/bin:/bin",
        },
        providerOrigin,
        launchEnvironment: JSON.stringify(
          localLaunchSettings({
            filesRoot: home,
            dispatchBinDir: home,
            claudeBin: "/fixture/missing-claude",
            codexBin,
            tls: undefined,
          } as never)
        ),
      });
      const readModels = vi.spyOn(agentModels, "readStoredAgentModelCatalog");
      const readChoices = vi.spyOn(agentModels, "readStoredModelCatalog");
      const { providerPlans, redeemCodexReset } = createRunnerUsage(
        runner.engines
      );
      const agentManager = {
        permitsRunnerAgentMcp: () => true,
        getAgent: async (id: string) => ({
          id,
          cwd: process.cwd(),
          placement: placementForRunner("local"),
          fullAccess: false,
        }),
        listAgents: async () => [],
      };
      const deps = {
        config: { authToken: secret },
        providerPlans,
        redeemCodexReset,
        agentManager,
        pool: { query: async () => ({ rows: [] }) },
        jobService: {
          getActiveRunForAgent: async (id: string) =>
            id === "job-agent" ? { id: "run-test" } : null,
        },
        getBearerToken: (request: { headers: { authorization?: string } }) =>
          request.headers.authorization?.replace(/^Bearer /, "") ?? null,
        validateAgentMcpToken,
        validateJobMcpToken,
        loginLinkStore: { issue: () => ({}) },
        templateService: {},
        brainStore: {},
        publishBrainChanged: () => {},
        mcpMethodNotAllowed: () => ({}),
      };
      await registerMcpRoutes(app, deps as never);
      await registerAgentUsageRoutes(app, {
        ...deps,
        appLog: app.log,
      } as never);
      await registerPluginRoutes(app, {
        pool: deps.pool as never,
        plugins: runnerPluginChecker(runner.engines),
      });
      await registerSystemRoutes(app, { pool: deps.pool } as never);
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const transcript: unknown[] = [
        {
          safety:
            "Loopback HTTP with scoped MCP tokens and the native runner. A public host lifecycle/CLI starts the real runner with a temporary home; real CLI subprocesses implement plugin changes and provider HTTP is redirected to an isolated loopback fixture.",
        },
      ];
      const models = await app.inject({
        method: "GET",
        url: "/api/v1/agent-models",
      });
      expect(models.json()).toHaveProperty("models.codex");
      expect(readModels).toHaveBeenCalledOnce();
      const plan = await app.inject({
        method: "GET",
        url: "/api/v1/usage/plans",
      });
      expect(plan.json()).toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({
            engine: "codex",
            plan: "Plus",
            source: "live",
          }),
        ]),
      });
      const pluginBefore = await app.inject({
        method: "GET",
        url: "/api/v1/plugin/status",
      });
      expect(pluginBefore.json()).toMatchObject({
        statuses: expect.arrayContaining([
          expect.objectContaining({ agentType: "codex", installed: false }),
        ]),
      });
      const plugin = await app.inject({
        method: "POST",
        url: "/api/v1/plugin/install",
        payload: { agentType: "codex" },
      });
      expect(plugin.json()).toMatchObject({
        status: { installed: true, currentVersion: "1.2.3" },
      });
      for (const [route, token] of [
        ["/api/mcp/agent-test", createAgentMcpToken(secret, "agent-test")],
        [
          "/api/mcp/jobs/run-test/job-agent",
          createJobMcpToken(secret, "run-test", "job-agent"),
        ],
      ]) {
        const client = new Client({ name: "safe-reset-proof", version: "1" });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(route, address), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          })
        );
        try {
          const tools = (await client.listTools()).tools;
          const reset = tools.find(
            (tool) => tool.name === "redeem_codex_reset"
          );
          expect(reset?.annotations).toMatchObject({
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
          });
          expect(
            tools.find((tool) => tool.name === "get_usage")?.annotations
              ?.readOnlyHint
          ).toBe(true);
          const usage = await client.callTool({
            name: "get_usage",
            arguments: { type: "codex" },
          });
          expect(usage.structuredContent).toMatchObject({
            providers: [
              {
                engine: "codex",
                plan: "Plus",
                models: expect.any(Array),
              },
            ],
          });
          expect(readChoices).toHaveBeenCalledWith("local", "codex");
          const invalid = await client.callTool({
            name: "redeem_codex_reset",
            arguments: { idempotencyKey: "not-a-uuid" },
          });
          expect(invalid.isError).toBe(true);
          const result = await client.callTool({
            name: "redeem_codex_reset",
            arguments: { idempotencyKey: key },
          });
          expect(result.structuredContent).toMatchObject({
            outcome,
            error: null,
            usage: {
              providers: expect.arrayContaining([
                expect.objectContaining({
                  engine: "codex",
                  limitResets: expect.objectContaining({ available: 3 }),
                }),
              ]),
            },
            refreshError: null,
          });
          expect(JSON.stringify(result)).not.toContain('"applicable"');
          transcript.push({
            route,
            listedTool: reset,
            arguments: { idempotencyKey: key },
            result,
          });
        } finally {
          await client.close();
        }
      }
      const ui = await app.inject({
        method: "POST",
        url: "/api/v1/usage/codex/resets/consume",
        payload: { idempotencyKey: key },
      });
      expect(ui.json()).toEqual(outcome);
      expect(consume).toHaveBeenCalledExactlyOnceWith(key);
      const invalidUi = await app.inject({
        method: "POST",
        url: "/api/v1/usage/codex/resets/consume",
        payload: { idempotencyKey: "invalid" },
      });
      expect(invalidUi.statusCode).toBe(400);
      for (const [route, token] of [
        ["/api/mcp/agent-test", createAgentMcpToken(secret, "other-agent")],
        [
          "/api/mcp/jobs/run-test/job-agent",
          createJobMcpToken(secret, "wrong-run", "job-agent"),
        ],
        [
          "/api/mcp/agent-test",
          createJobMcpToken(secret, "run-test", "job-agent"),
        ],
      ]) {
        const response = await app.inject({
          method: "POST",
          url: route,
          headers: { authorization: `Bearer ${token}` },
          payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        });
        expect(response.statusCode).toBe(403);
        transcript.push({ route, wrongScopeStatus: response.statusCode });
      }
      for (const route of ["/api/mcp", "/api/mcp/agent-test"]) {
        const client = new Client({ name: "unprivileged-test", version: "1" });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(route, address))
        );
        try {
          if (route === "/api/mcp") {
            await expect(client.listTools()).rejects.toThrow(
              "Method not found"
            );
            await expect(
              client.callTool({
                name: "redeem_codex_reset",
                arguments: { idempotencyKey: key },
              })
            ).rejects.toThrow();
          } else {
            expect(
              (await client.listTools()).tools.some(
                (tool) => tool.name === "redeem_codex_reset"
              )
            ).toBe(false);
            expect(
              (
                await client.callTool({
                  name: "redeem_codex_reset",
                  arguments: { idempotencyKey: key },
                })
              ).isError
            ).toBe(true);
          }
          transcript.push({
            route,
            withoutScopedBearer: "redemption unavailable",
          });
        } finally {
          await client.close();
        }
      }
      transcript.push({
        providerExecutionCount: consume.mock.calls.length,
        uiResponse: ui.json(),
        mocked: true,
      });
      if (process.env.CODEX_RESET_PROOF_PATH)
        await writeFile(
          process.env.CODEX_RESET_PROOF_PATH,
          JSON.stringify(transcript, null, 2)
        );
    } finally {
      await app.close();
      await runner?.stop();
      await mockProvider.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});

it("agent and runner usage routes share scoped reports, reset envelopes and UUID validation", async () => {
  const app = Fastify();
  const localPlans = Object.assign(
    vi.fn(async () => report),
    { invalidate: vi.fn() }
  );
  const scopedReport = { ...report, checkedAt: "2026-11-24T12:00:00Z" };
  const scopedPlans = Object.assign(
    vi.fn(async () => scopedReport),
    { invalidate: vi.fn() }
  );
  const redeem = vi.fn(async () => ({
    outcome,
    error: null,
    usage: scopedReport,
    refreshError: null,
  }));
  const scoped = { providerPlans: scopedPlans, redeemCodexReset: redeem };
  await registerAgentUsageRoutes(app, {
    providerPlans: localPlans,
    redeemCodexReset: redeem,
    agentManager: {
      permitsRunnerAgentMcp: () => true,
      getAgent: async (id: string) => (id === "missing" ? null : { id }),
    },
    usageForAgent: async () => scoped,
    usageForRunner: () => scoped,
  } as never);
  try {
    for (const prefix of [
      "/api/v1/agents/fixture/usage",
      "/api/v1/runners/fixture/usage",
    ]) {
      const plans = await app.inject({
        method: "GET",
        url: prefix + "/plans?force=1",
      });
      expect(plans.json()).toEqual(scopedReport);
      const invalid = await app.inject({
        method: "POST",
        url: prefix + "/codex/resets/consume",
        payload: { idempotencyKey: "bad" },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toEqual({
        error: "idempotencyKey must be a UUID.",
      });
      const result = await app.inject({
        method: "POST",
        url: prefix + "/codex/resets/consume",
        payload: { idempotencyKey: key },
      });
      expect(result.json()).toEqual(outcome);
    }
    expect(localPlans).not.toHaveBeenCalled();
    expect(scopedPlans).toHaveBeenCalledWith({
      force: true,
      refreshAntigravity: true,
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/agents/missing/usage/plans",
        })
      ).statusCode
    ).toBe(404);
  } finally {
    await app.close();
  }
});
