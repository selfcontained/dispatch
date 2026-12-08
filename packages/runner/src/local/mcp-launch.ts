import {
  RunnerCallError,
  sessionToWire,
  type Req,
} from "@dispatch/runner-protocol/contract";

/** Structural schema validation is shared; session ownership is a runner boundary rule. */
export function validateLocalMcpPaths(request: Req<"session.launch">): void {
  const session = sessionToWire(request.session);
  for (const entry of request.mcp) {
    if (!("local" in entry)) continue;
    const path = entry.local.path;
    const job =
      /^\/mcp\/jobs\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/([^/]+)$/.exec(
        path
      );
    if ("url" in entry || !(path === `/mcp/${session}` || job?.[2] === session))
      throw new RunnerCallError({
        code: "invalid",
        message: "Local MCP path does not match the launched session",
      });
  }
}
