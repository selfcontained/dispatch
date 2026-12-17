import { runnerIdForPlacement } from "../../runners/host.js";
import type { FastifyInstance } from "fastify";
import { previewOpenUrl, type AgentPreviewResponse } from "@dispatch/shared";
import type { AgentRouteDeps } from "./shared.js";

export async function registerAgentPullRequestRoutes(
  app: FastifyInstance,
  deps: AgentRouteDeps
) {
  app.post<{
    Params: { id: string };
    Body: { url: string; assessmentId: string };
  }>(
    "/api/v1/agents/:id/pull-requests/explain",
    {
      schema: {
        body: {
          type: "object",
          required: ["url", "assessmentId"],
          additionalProperties: false,
          properties: {
            url: { type: "string", format: "uri", maxLength: 4096 },
            assessmentId: { type: "string", pattern: "^[0-9]{1,19}$" },
          },
        },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      // This paid action is browser-only, never an agent bearer-token capability.
      if (request.headers.authorization)
        return reply
          .code(403)
          .send({ error: "Use the browser to explain an assessment." });
      const agent = await deps.agentManager.getAgent(request.params.id);
      if (!agent) return reply.code(404).send({ error: "Agent not found." });
      if (!deps.riskExplanations)
        return reply.code(503).send({ error: "Explanation unavailable." });
      const result = await deps.riskExplanations.explain({
        assessmentId: request.body.assessmentId,
        url: request.body.url,
        runnerId: runnerIdForPlacement(agent.placement) ?? null,
      });
      // Reason codes only: never the URL, evidence or provider payload.
      if (result.state !== "ready" && result.state !== "pending")
        request.log.info(
          {
            assessmentId: request.body.assessmentId,
            state: result.state,
            reason: result.reason,
          },
          "Merge-risk explanation did not complete"
        );
      return result;
    }
  );
  // The agent's most recent posted, authored, still-open managed preview.
  // Closed previews, legacy URL-only cards and unposted drafts never count.
  app.get<{ Params: { id: string } }>(
    "/api/v1/agents/:id/preview",
    async (request, reply): Promise<AgentPreviewResponse | void> => {
      if (!(await deps.agentManager.getAgent(request.params.id)))
        return reply.code(404).send({ error: "Agent not found." });
      const record = await deps.previews?.currentForAgent(request.params.id);
      if (!record) return { preview: null };
      return {
        preview: {
          id: record.id,
          url: previewOpenUrl(record.id),
          title: record.title,
          port: record.port,
          path: record.path,
          runnerLabel: record.runnerLabel,
          status: record.status,
        },
      };
    }
  );
  app.get<{ Params: { id: string } }>(
    "/api/v1/agents/:id/pull-requests",
    async (request, reply) => {
      if (!(await deps.agentManager.getAgent(request.params.id)))
        return reply.code(404).send({ error: "Agent not found." });
      return { pullRequests: deps.pullRequests?.get(request.params.id) ?? [] };
    }
  );
  app.post<{ Params: { id: string }; Body: { url: string } }>(
    "/api/v1/agents/:id/pull-requests/refresh",
    {
      schema: {
        body: {
          type: "object",
          required: ["url"],
          properties: {
            url: { type: "string", format: "uri", maxLength: 4096 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      if (!(await deps.agentManager.getAgent(request.params.id)))
        return reply.code(404).send({ error: "Agent not found." });
      if (!deps.pullRequests)
        return reply.code(503).send({ error: "PR tracking unavailable." });
      try {
        return {
          pullRequests: await deps.pullRequests.refreshOne(
            request.params.id,
            request.body.url
          ),
        };
      } catch (error) {
        return reply.code(409).send({
          error:
            error instanceof Error
              ? error.message
              : "Could not refresh PR. Please try again.",
        });
      }
    }
  );
  app.post<{ Params: { id: string }; Body: { url: string } }>(
    "/api/v1/agents/:id/pull-requests/dismiss",
    {
      schema: {
        body: {
          type: "object",
          required: ["url"],
          properties: {
            url: { type: "string", format: "uri", maxLength: 4096 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      if (!(await deps.agentManager.getAgent(request.params.id)))
        return reply.code(404).send({ error: "Agent not found." });
      if (!deps.pullRequests)
        return reply.code(503).send({ error: "PR tracking unavailable." });
      await deps.pullRequests.dismiss(request.params.id, request.body.url);
      return { pullRequests: deps.pullRequests.get(request.params.id) };
    }
  );
}
