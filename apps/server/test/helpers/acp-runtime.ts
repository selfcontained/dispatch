import "../setup-runner-identity.js";
/** Scripted fixture carriers are converted into the same production directory port. */
import {
  createAcpRuntime as createRuntime,
  type AcpRuntimeDeps as ActualDeps,
} from "../../src/agents/acp/runtime.js";
import {
  runnerDirectory,
  type RunnerDirectoryPorts,
  type CheckoutDirectory,
} from "../../src/runners/directory.js";
import type { SessionTransport } from "../../src/runners/session.js";
export * from "../../src/agents/acp/runtime.js";
export type AcpRuntimeDeps = Omit<ActualDeps, "runners"> & {
  runners?: CheckoutDirectory;
  remote?: RunnerDirectoryPorts["remote"];
  localRunner?: () => SessionTransport | undefined;
};
export function createAcpRuntime(deps: AcpRuntimeDeps) {
  return createRuntime({
    ...deps,
    runners:
      deps.runners ??
      runnerDirectory({
        remote: deps.remote,
        child: deps.localRunner as RunnerDirectoryPorts["child"],
      }),
  });
}
