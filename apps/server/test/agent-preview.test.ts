import "./setup-runner-identity.js";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerAgentPullRequestRoutes } from "../src/routes/agents/pull-request-routes.js";
import type { AgentRouteDeps } from "../src/routes/agents/shared.js";
import type { PreviewRecord } from "../src/previews/store.js";

const record: PreviewRecord = {
  id: "prv_currentpreview",
  agentId: "a",
  runnerId: "rnr_local",
  runnerLabel: "This Mac",
  host: "127.0.0.1",
  port: 5173,
  path: "/docs",
  title: "Docs",
  status: "open",
  lease: null,
  postRequestId: "default",
  postedBlockId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  closedAt: null,
};

describe("agent current preview", () => {
  it("returns the agent's current posted managed preview with url = openUrl", async () => {
    const app = Fastify();
    const currentForAgent = vi.fn().mockResolvedValue(record);
    await registerAgentPullRequestRoutes(app, {
      pool: { query: vi.fn() },
      agentManager: {
        getAgent: async (id: string) => (id === "a" ? { id } : null),
      },
      previews: { currentForAgent },
    } as unknown as AgentRouteDeps);
    try {
      expect((await app.inject("/api/v1/agents/a/preview")).json()).toEqual({
        preview: {
          id: "prv_currentpreview",
          url: "/api/v1/previews/prv_currentpreview/open",
          title: "Docs",
          port: 5173,
          path: "/docs",
          runnerLabel: "This Mac",
          status: "open",
        },
      });
      expect(currentForAgent).toHaveBeenCalledWith("a");
      currentForAgent.mockResolvedValue(null);
      expect((await app.inject("/api/v1/agents/a/preview")).json()).toEqual({
        preview: null,
      });
      expect(
        (await app.inject("/api/v1/agents/missing/preview")).statusCode
      ).toBe(404);
    } finally {
      await app.close();
    }
  });
});
