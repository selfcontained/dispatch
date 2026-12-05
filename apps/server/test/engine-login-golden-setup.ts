import type { FastifyInstance } from "fastify";
import type { EngineCalls } from "@dispatch/runner-host";
import { createTestEngineManager } from "./helpers/runner-host-public.js";
import { startPublicRunner } from "./helpers/public-runner.js";
import { localLaunchSettings } from "../src/agents/acp/launch-env.js";
import { createRunnerUsage } from "../src/agents/codex-reset.js";
import { readStoredModelCatalog } from "../src/agents/engine-models.js";
import { registerEngineLoginRoutes } from "../src/routes/engine-login.js";
import { registerEngineManagementRoutes } from "../src/routes/engine-management.js";
export type GoldenVia = "child";
/** App routes over a real public runner; scripted calls cover response projection. */
export async function buildEngineLoginApp(
  app: FastifyInstance,
  opts: {
    bins: {
      claude: string;
      codex: string;
      opencode: string;
      antigravity: string;
    };
    env: NodeJS.ProcessEnv;
    via?: GoldenVia;
    calls?: EngineCalls;
  }
): Promise<() => Promise<void>> {
  if (!opts.env.HOME)
    throw new Error("Login fixture requires an isolated HOME");
  const env = Object.fromEntries(
    Object.entries(opts.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );
  const runner = opts.calls
    ? undefined
    : await startPublicRunner({
        env,
        launchEnvironment: JSON.stringify(
          localLaunchSettings({
            filesRoot: opts.env.HOME,
            dispatchBinDir: opts.env.HOME,
            tls: undefined,
            claudeBin: opts.bins.claude,
            codexBin: opts.bins.codex,
            opencodeBin: opts.bins.opencode,
            antigravityBin: opts.bins.antigravity,
            acpAdapter: undefined,
          })
        ),
      });
  const calls = opts.calls ?? runner!.engines;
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
  try {
    await registerEngineLoginRoutes(app, manager, () => ({
      runnerId: "local",
    }));
    await registerEngineManagementRoutes(app, manager);
    return async () => {
      await runner?.stop();
    };
  } catch (error) {
    await runner?.stop();
    throw error;
  }
}
