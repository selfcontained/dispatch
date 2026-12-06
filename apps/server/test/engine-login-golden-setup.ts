import type { FastifyInstance } from "fastify";
import type { EngineCalls } from "@dispatch/runner-host";
import { createTestEngineManager } from "./helpers/runner-host-public.js";
import { createRunnerUsage } from "../src/agents/codex-reset.js";
import { readStoredModelCatalog } from "../src/agents/engine-models.js";
import { registerEngineLoginRoutes } from "../src/routes/engine-login.js";
import { registerEngineManagementRoutes } from "../src/routes/engine-management.js";
/** Real app routes and engine manager over an explicit typed runner boundary. */
export async function buildEngineLoginApp(
  app: FastifyInstance,
  opts: {
    calls: EngineCalls;
  }
): Promise<void> {
  const calls = opts.calls;
  const usage = createRunnerUsage(calls);
  const manager = createTestEngineManager({
    engineActions: {
      calls: () => calls,
      models: (scope, engine, model) =>
        readStoredModelCatalog(scope.runnerId, engine, model),
      usage: () => usage,
      updates: () => ({
        read: async () => ({}),
        start: async () => {
          throw new Error("Unexpected update in login fixture");
        },
      }),
    },
  });
  await registerEngineLoginRoutes(app, manager, () => ({
    runnerId: "local",
  }));
  await registerEngineManagementRoutes(app, manager);
}
