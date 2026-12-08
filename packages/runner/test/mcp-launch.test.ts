import { expect, it } from "vitest";
import { sessionFromWire, type Req } from "@dispatch/runner-protocol/contract";
import { validateLocalMcpPaths } from "../src/local/mcp-launch.js";
const request = (path: string) =>
  ({
    session: sessionFromWire("agt_test"),
    mcp: [{ name: "dispatch", local: { path }, token: "token" }],
  }) as Req<"session.launch">;
it("binds local MCP paths to their launched session", () => {
  expect(() => validateLocalMcpPaths(request("/mcp/agt_test"))).not.toThrow();
  expect(() =>
    validateLocalMcpPaths(
      request("/mcp/jobs/11111111-1111-1111-1111-111111111111/agt_test")
    )
  ).not.toThrow();
  for (const path of [
    "/mcp/agt_other",
    "/mcp/jobs/not-a-uuid/agt_test",
    "/mcp/agt_test?other=agt_other",
    "/mcp/../agt_test",
    "https://server/mcp/agt_test",
    "/mcp/jobs/11111111-1111-1111-1111-111111111111/agt_other",
  ])
    expect(() => validateLocalMcpPaths(request(path))).toThrowError(
      expect.objectContaining({ code: "invalid" })
    );
});
