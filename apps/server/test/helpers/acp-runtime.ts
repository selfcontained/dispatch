import { runnerIdFromWire } from "@dispatch/runner-protocol/contract";
import { RUNNER_WIRE_VERSION } from "@dispatch/runner-protocol";
import "../setup-runner-identity.js";
/** Scripted fixture carriers are converted into the same production directory port. */
import {
  createAcpRuntime as createRuntime,
  type AcpRuntimeDeps as ActualDeps,
} from "../../src/agents/acp/runtime.js";
import {
  runnerDirectory,
  type RunnerDirectoryPorts,
} from "./runner-host-public.js";
import { type CheckoutDirectory } from "@dispatch/runner-host";
type Lifecycle = NonNullable<
  import("@dispatch/runner-host").RunnerDirectory["lifecycle"]
>;
type LocalSessionRunner = Pick<
  NonNullable<ReturnType<Lifecycle["connection"]>>,
  "call" | "openStream"
>;
import type { Runner } from "@dispatch/runner-protocol/contract";
type SessionTransport = LocalSessionRunner &
  Partial<Pick<Runner, "describe" | "connection">>;
export * from "../../src/agents/acp/runtime.js";
export type AcpRuntimeDeps = Omit<ActualDeps, "runners"> & {
  runners?: CheckoutDirectory;
  remote?: RunnerDirectoryPorts["remote"];
  localRunner?: () => SessionTransport | undefined;
};
export function createAcpRuntime(deps: AcpRuntimeDeps) {
  const runnerIds = new Set<string>();
  const remember = (id: string | null | undefined) => {
    if (id) runnerIds.add(id);
  };
  const remote =
    deps.remote && !deps.remote.runnerDescriptions
      ? {
          ...deps.remote,
          runnerDescriptions: () =>
            [...runnerIds].map((id) => ({
              runnerId: runnerIdFromWire(id),
              displayName: id,
              build: { version: "fixture" },
              protocol: RUNNER_WIRE_VERSION,
              engines: [],
              capabilities: { sessionEvents: { version: 1, adapters: {} } },
            })),
        }
      : deps.remote;
  const runtime = createRuntime({
    ...deps,
    placement: async (id) => {
      const placement = (await deps.placement?.(id)) ?? null;
      remember(placement);
      return placement;
    },
    runners:
      deps.runners ??
      runnerDirectory({
        remote: remote as RunnerDirectoryPorts["remote"],
        child: deps.localRunner as RunnerDirectoryPorts["child"],
      }),
  });
  const launch = runtime.launch.bind(runtime);
  runtime.launch = async (input) => {
    remember(input.placement);
    return launch(input);
  };
  return runtime;
}
