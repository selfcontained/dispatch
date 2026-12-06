/** Unit adapters use an explicit synthetic registration; production has no sentinel fallback. */
import "./setup-runner-embedding.js";
import { createRunnerDirectory } from "@dispatch/runner-host";
const unused = () => {
  throw new Error("Identity setup does not use service ports");
};
const { loadRunnerDirectory } = createRunnerDirectory({
  privateState: {
    readPrivate: unused,
    writeAtomic: unused,
    syncDirectory: unused,
  },
  engines: { runnerPluginChecker: unused, engineStatusPresentation: unused },
});
await loadRunnerDirectory({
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

/** App-owned registration facts seeded by this fixture, independent of host implementation state. */
export type RunnerIdentityFixture = {
  runners: Array<{
    id: string;
    name: string;
    builtIn: boolean;
    revoked: boolean;
  }>;
  defaultRunnerId: string | null;
};
export const SEEDED_RUNNER_IDENTITIES: RunnerIdentityFixture = {
  runners: [{ id: "local", name: "Local", builtIn: true, revoked: false }],
  defaultRunnerId: "local",
};
