import { isolateTestState } from "../../../scripts/test-support/isolated-state.js";
isolateTestState();
/** Unit adapters use an explicit synthetic registration; production has no sentinel fallback. */
import { runnerIdentities } from "../../runner-host/src/runners/identity.js";
await runnerIdentities.load({
  query: async () => ({
    rows: [
      {
        id: "local",
        name: "Local",
        built_in: true,
        revoked_at: null,
        default_runner_id: "local",
      },
    ],
  }),
} as never);
