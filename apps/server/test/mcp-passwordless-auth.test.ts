import { describe, expect, it } from "vitest";
import { useInjectApp } from "./helpers/inject-app.js";
describe("passwordless scoped MCP authentication", () => {
  const ctx = useInjectApp({ setupAuth: false });
  it("requires matching scoped bearer", async () => {
    const secret = (
      await ctx.pool.query<{ value: string }>(
        "SELECT value FROM settings WHERE key = 'auth_token'"
      )
    ).rows[0]!.value;
    const id = "agt_authmatrix";
    const run = "run_authmatrix";
    const agent = ctx.auth.createAgentMcpToken(secret, id);
    const job = ctx.auth.createJobMcpToken(secret, run, id);
    for (const [url, right, wrong] of [
      [`/api/mcp/${id}`, agent, job],
      [`/api/mcp/jobs/${run}/${id}`, job, agent],
    ]) {
      for (const headers of [{}, { cookie: await ctx.sessionCookie() }]) {
        const res = await ctx.app.inject({
          method: "POST",
          url,
          headers,
          payload: {},
        });
        expect(res.statusCode).toBe(401);
      }
      for (const token of [
        secret,
        wrong,
        ctx.auth.createAgentMcpToken(secret, "agt_other"),
      ]) {
        const res = await ctx.app.inject({
          method: "POST",
          url,
          headers: {
            authorization: `Bearer ${token}`,
            cookie: await ctx.sessionCookie(),
          },
          payload: {},
        });
        expect(res.statusCode).toBe(403);
      }
      // Correct credentials pass authentication and reach the missing-agent lookup.
      const res = await ctx.app.inject({
        method: "POST",
        url,
        headers: { authorization: `Bearer ${right}` },
        payload: {},
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "Agent not found." });
    }
  });
});
