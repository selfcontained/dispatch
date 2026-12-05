import type { EnginePorts } from "../../src/ports.js";
import type { PluginEngine } from "@dispatch/runner-protocol/plugin-engines";
/** Fixed port answers: application plugin/status projection is tested separately. */
const status = (agentType: PluginEngine) => ({
  agentType,
  installed: true,
  enabled: true,
  currentVersion: null,
  latestVersion: null,
  updateAvailable: false,
});
export const hostEnginePorts: EnginePorts = {
  runnerPluginChecker(calls, plugin) {
    const change = async (
      engine: PluginEngine,
      action: "install" | "update"
    ) => {
      await calls.call("engine.plugin.apply", {
        requestId: "fixture-plugin-change",
        engine,
        plugin: plugin!,
        action,
      });
      return {
        status: status(engine),
        ranCommands: [],
        probeFailed: false,
        error: null,
      };
    };
    return {
      async getStatus(engine) {
        await calls.call("engine.plugin.status", { engine, plugin: plugin! });
        return status(engine);
      },
      install: (engine) => change(engine, "install"),
      update: (engine) => change(engine, "update"),
    };
  },
  async engineStatusPresentation() {
    throw new Error("Unexpected presentation port call in routing fixture");
  },
};
