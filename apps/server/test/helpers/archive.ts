/** Archive fixtures expose carriers only here; the production API takes a directory. */
import * as actual from "../../src/agents/archive.js";
import {
  runnerDirectory,
  type RunnerDirectoryPorts,
} from "./runner-host-public.js";
import { type CheckoutDirectory } from "@dispatch/runner-host";
export * from "../../src/agents/archive.js";
type LegacyPorts = {
  runners?: CheckoutDirectory;
  remote?: RunnerDirectoryPorts["remote"];
  localRunnerChild?: RunnerDirectoryPorts["child"];
};
export type ArchiveDeps = Omit<actual.ArchiveDeps, "runners"> & LegacyPorts;
type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest]
  ? Rest
  : never;
function adapt<F extends (...args: any[]) => any>(fn: F) {
  return (
    deps: Omit<Parameters<F>[0], "runners"> & LegacyPorts,
    ...args: Tail<Parameters<F>>
  ): ReturnType<F> =>
    fn(
      {
        ...deps,
        runners:
          deps.runners ??
          runnerDirectory({
            remote: deps.remote,
            child: deps.localRunnerChild,
          }),
      },
      ...args
    );
}
export const beginArchive = adapt(actual.beginArchive);
export const executeArchive = adapt(actual.executeArchive);
export const deleteAgentDirect = adapt(actual.deleteAgentDirect);
export const previewArchive = adapt(actual.previewArchive);
export const finishCheckout = adapt(actual.finishCheckout);
