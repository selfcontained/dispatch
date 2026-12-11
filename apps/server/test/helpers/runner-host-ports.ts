import type { RunnerHostPorts } from "@dispatch/runner-host";
import type { PluginStatusChecker } from "@dispatch/runner-protocol/plugin-engines";

/** Loading fixture identity/placement does not load server route/update graphs. */
export const hostEnginePorts = {
  runnerPluginChecker(
    ...[engines, plugin]: Parameters<
      RunnerHostPorts["engines"]["runnerPluginChecker"]
    >
  ): PluginStatusChecker {
    let loaded: Promise<PluginStatusChecker> | undefined;
    const checker = () =>
      (loaded ??= import("../../src/routes/plugin.js").then((module) =>
        module.runnerPluginChecker(engines, plugin)
      ));
    return {
      getStatus: (engine, options) =>
        checker().then((value) => value.getStatus(engine, options)),
      install: (engine) => checker().then((value) => value.install(engine)),
      update: (engine) => checker().then((value) => value.update(engine)),
    };
  },
  engineStatusPresentation: async (
    ...args: Parameters<
      typeof import("../../src/agents/engine-update-operations.js").engineStatusPresentation
    >
  ) =>
    (
      await import("../../src/agents/engine-update-operations.js")
    ).engineStatusPresentation(...args),
};
export const hostPrivateState: RunnerHostPorts["privateState"] = {
  readPrivate: async (file, options) =>
    (await import("../../src/update-recovery/files.js")).readPrivate(
      file,
      options
    ),
  writeAtomic: async (file, content) =>
    (await import("../../src/update-recovery/files.js")).writeAtomic(
      file,
      content
    ),
  syncDirectory: async (directory) =>
    (await import("../../src/update-recovery/files.js")).syncDirectory(
      directory
    ),
};
