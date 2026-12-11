import {
  RunnerCallError,
  type UpcallHandler,
} from "@dispatch/runner-protocol/contract";
import { getBearerToken } from "../server/http-helpers.js";
import { serveAgentMcp, type McpRouteDeps } from "./mcp.js";
import { handleWebMcpRequest } from "../shared/mcp/server.js";

/** Caller identity comes from the authenticated connection, never the payload. */
export function agentMcpUpcall(
  deps: McpRouteDeps,
  runnerId: string
): UpcallHandler {
  return async (input, { signal, responseFinished }) => {
    const path =
      /^\/mcp\/(?:jobs\/([0-9a-fA-F-]{36})\/)?(agt_[a-zA-Z0-9_-]+)$/.exec(
        input.path
      );
    if (!path)
      throw new RunnerCallError({
        code: "not_found",
        message: "Agent MCP route not found.",
      });
    let body: unknown;
    try {
      body = JSON.parse(input.body);
    } catch {
      return Response.json({ error: "Invalid JSON body." }, { status: 400 });
    }
    const headers = new Headers({ "content-type": input.contentType });
    if (input.accept !== undefined) headers.set("accept", input.accept);
    if (input.protocolVersion !== undefined)
      headers.set("mcp-protocol-version", input.protocolVersion);
    let dispatched = false;
    const response = await serveAgentMcp(
      deps,
      { agentId: path[2], ...(path[1] && { runId: path[1] }) },
      body,
      {
        token: getBearerToken({
          headers: { authorization: input.authorization },
        }),
        runnerId,
        whenResponseFinished: () => responseFinished,
      },
      (context) => {
        dispatched = true;
        return handleWebMcpRequest(
          new Request("http://dispatch.invalid/mcp", {
            method: "POST",
            headers,
            signal,
          }),
          body,
          context,
          responseFinished
        );
      }
    );
    if (!response) throw new Error("MCP upcall did not return a response");
    const code = (
      {
        401: "unauthenticated",
        403: "forbidden",
        404: "not_found",
        413: "too_large",
        503: "unavailable",
      } as const
    )[response.status as 401 | 403 | 404 | 413 | 503];
    if (code && !dispatched) {
      const error = (await response.json()) as { error?: string };
      throw new RunnerCallError({
        code,
        message:
          typeof error.error === "string" ? error.error : "MCP request failed",
      });
    }
    return response;
  };
}
