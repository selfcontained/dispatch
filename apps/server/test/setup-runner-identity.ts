/** Unit adapters use an explicit synthetic registration; production has no sentinel fallback. */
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
