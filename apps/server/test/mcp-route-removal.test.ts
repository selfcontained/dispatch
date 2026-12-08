import { expect, it } from "vitest";
import { useInjectApp } from "./helpers/inject-app.js";
const ctx = useInjectApp();
it("the web listener has no agent or job MCP routes, including GET/DELETE", async () => {
  const token = (
    await ctx.pool.query("SELECT value FROM settings WHERE key = 'auth_token'")
  ).rows[0].value;
  for (const url of [
    "/api/mcp/agt_removed",
    "/api/mcp/jobs/11111111-1111-4111-8111-111111111111/agt_removed",
  ])
    for (const method of ["POST", "GET", "DELETE"] as const) {
      const response = await ctx.app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${token}` },
        ...(method === "POST" && { payload: {} }),
      });
      expect(response.statusCode).toBe(404);
    }
});
