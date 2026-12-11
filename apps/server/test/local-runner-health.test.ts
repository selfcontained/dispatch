import Fastify from "fastify";
import { expect, it } from "vitest";
import { registerSystemRoutes } from "../src/routes/system.js";

it("keeps HTTP and database liveness available while Local fails and recovers", async () => {
  const app = Fastify();
  let localRunner: { state: "starting" | "failed" | "ready"; reason?: string } =
    { state: "starting" };
  try {
    await registerSystemRoutes(app, {
      pool: { query: async () => ({ rows: [{ now: "now" }] }) },
      localRunnerStatus: () => localRunner,
    } as unknown as Parameters<typeof registerSystemRoutes>[1]);
    for (const next of [
      { state: "starting" },
      {
        state: "failed",
        reason: "Runtime permissions or ownership are unsafe",
      },
      { state: "ready" },
    ] as const) {
      localRunner = next;
      const result = await app.inject({ url: "/api/v1/health" });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({
        status: "ok",
        db: "ok",
        localRunner: next,
        agentReadiness: next.state === "ready" ? "ready" : "unavailable",
      });
    }
  } finally {
    await app.close();
  }
});
