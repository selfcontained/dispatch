import "./setup-runner-identity.js";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerAgentPromptRoutes } from "../src/routes/agents/prompt-routes.js";
import type { AgentRouteDeps } from "../src/routes/agents/shared.js";

describe("MCP inventory boundary", () => {
  it.each([
    ["antigravity", "unsupported", "antigravity"],
    ["opencode", "unsupported", "opencode"],
    ["claude", "unsupported", undefined],
    ["codex", "unsupported", undefined],
    ["antigravity", "offline", undefined],
    ["opencode", "unavailable", undefined],
    ["antigravity", "ok", undefined],
  ] as const)(
    "explains %s only when inventory is %s",
    async (type, status, unsupportedEngine) => {
      const app = Fastify();
      const result = { agentId: "child", status, inventory: null };
      await registerAgentPromptRoutes(app, {
        agentManager: {
          getAgent: async () => ({ type }),
          getMcpInventory: async () => result,
        },
      } as unknown as AgentRouteDeps);
      try {
        const response = await app.inject({
          url: "/api/v1/agents/child/mcp-inventory",
        });
        expect(response.json()).toEqual({
          ...result,
          ...(unsupportedEngine ? { unsupportedEngine } : {}),
        });
      } finally {
        await app.close();
      }
    }
  );
  it("targets the requested child only, does not launch, and preserves response states", async () => {
    const app = Fastify();
    const getMcpInventory = vi.fn(async (agentId) => ({
      agentId,
      status: "unsupported",
      inventory: null,
    }));
    await registerAgentPromptRoutes(app, {
      agentManager: {
        getAgent: async (id: string) => (id === "missing" ? null : {}),
        getMcpInventory,
      },
    } as unknown as AgentRouteDeps);
    try {
      const response = await app.inject({
        url: "/api/v1/agents/child/mcp-inventory",
      });
      expect(response.json()).toEqual({
        agentId: "child",
        status: "unsupported",
        inventory: null,
      });
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(getMcpInventory).toHaveBeenCalledExactlyOnceWith("child");
      expect(
        (await app.inject({ url: "/api/v1/agents/missing/mcp-inventory" }))
          .statusCode
      ).toBe(404);
      expect(getMcpInventory).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
