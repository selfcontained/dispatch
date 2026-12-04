import { runLocalRunner } from "../../src/local/child.js";
import { engineVersion } from "../../src/workload/agents/engine-availability.js";
import { EngineRunnerExecutor } from "../../src/workload/agents/remote/engine-runner-executor.js";
const bin = process.env.PROBE_TEST_BIN!;
const enrolled = new EngineRunnerExecutor({
  uid: process.getuid!(),
  gid: process.getgid!(),
  env: process.env,
  engines: {
    claude: { bin },
    codex: { bin: null },
    opencode: { bin: null },
    antigravity: { bin: null },
  },
  wrap: (bin, args) => ({ bin, args }),
});
await runLocalRunner(
  { version: "0.0.0-test" },
  {
    handlers: () => ({
      calls: {
        "engine.models": async () => {
          await Promise.all([engineVersion(bin), enrolled.inventory()]);
          return { defaultModel: null, models: [] };
        },
      },
    }),
  }
);
