import { createRunnerDirectory } from "@dispatch/runner-host";
const directory = createRunnerDirectory({
  privateState: {} as never,
  engines: {} as never,
});
export const runnerDirectory = directory.runnerDirectory;
export const controllerPlacement = () => directory.placementForRunner("local");
