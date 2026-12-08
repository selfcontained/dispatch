// Test-only adapter for exercising the MCP service with Fastify injection.
// Product MCP is served exclusively through runner upcalls.
import type { FastifyInstance } from "fastify";
import { serveAgentMcp, type McpRouteDeps } from "../../src/routes/mcp.js";
import { handleMcpRequest } from "../../src/shared/mcp/server.js";
import { getBearerToken } from "../../src/server/http-helpers.js";
function onceResponseFinished(res: {
  writableEnded?: boolean;
  once(event: string, listener: () => void): unknown;
}): Promise<void> {
  if (res.writableEnded) return Promise.resolve();
  return new Promise<void>((resolve) => {
    res.once("finish", () => resolve());
    res.once("close", () => resolve());
  });
}

export async function registerMcpFixture(
  app: FastifyInstance,
  deps: McpRouteDeps & {
    getBearerToken?: typeof getBearerToken;
    mcpMethodNotAllowed?: () => unknown;
  }
): Promise<void> {
  for (const path of ["/mcp/jobs/:runId/:agentId", "/mcp/:agentId"]) {
    app.post(
      path,
      { config: { retireLostAfterHandler: true } },
      async (request, reply) => {
        const params = request.params as { agentId: string; runId?: string };
        let responseFinished: Promise<void>;
        const response = await serveAgentMcp(
          deps,
          params,
          request.body,
          {
            token: (deps.getBearerToken ?? getBearerToken)(request),
            whenResponseFinished: () => responseFinished,
          },
          async (context) => {
            reply.hijack();
            responseFinished = onceResponseFinished(reply.raw);
            await handleMcpRequest(
              request.raw,
              reply.raw,
              request.body,
              context
            );
          }
        );
        if (response)
          return reply.code(response.status).send(await response.json());
      }
    );
  }
  app.get("/mcp/:agentId", async (_, reply) => {
    return reply.code(405).send(
      deps.mcpMethodNotAllowed?.() ?? {
        error: { code: -32000, message: "Method not allowed." },
      }
    );
  });

  app.delete("/mcp/:agentId", async (_, reply) => {
    return reply.code(405).send(
      deps.mcpMethodNotAllowed?.() ?? {
        error: { code: -32000, message: "Method not allowed." },
      }
    );
  });
}
