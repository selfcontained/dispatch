import { localEngineCalls, scopedEngineCalls } from "./local.js";
import { engineScopeForRunner } from "./placement.js";
import type { RunnerEngineCalls } from "./engine-calls.js";
import {
  localSessionRunner,
  enrolledSessionRunner,
  type SessionRunners,
  type SessionRunner,
} from "./session.js";
export type { SessionRunners, SessionRunner } from "./session.js";
import {
  localRunnerSettings,
  enrolledRunnerSettings,
  type RunnerSettings,
} from "./settings-namespace.js";
import {
  RUNNER_WIRE_VERSION,
  MAX_CHECKOUT_COMMAND_FILE_BYTES,
  parseRunnerHealth,
} from "@dispatch/runner-protocol";
import {
  runnerIdFromWire,
  placementOf,
  sessionFromWire,
  placementRunner,
  runnerIdToWire,
  samePlacement,
  type Placement,
  type Runner,
  type RunnerDescription,
  type Runners,
} from "@dispatch/runner-protocol/contract";
import type { RemoteRunnerService } from "../agents/remote/service.js";
import { controllerPlacement, LOCAL_RUNNER_ID } from "./placement.js";
import { typedTerminal } from "../terminal/typed.js";
import { createLocalCheckoutRunner, type CheckoutSession } from "./local.js";
export type { CheckoutSession } from "./local.js";
import { createEnrolledCheckoutRunner } from "./enrolled/checkout.js";
import type { RunnerSnapshots } from "./snapshots.js";

export type CheckoutCommandRunners = {
  remote?: RemoteRunnerService;
  /** The local runner child, once the app has started it. */
  child?: () => Runner | undefined;
  /**
   * Where runners' last reports live. With it, listing runners reads health
   * from the snapshot and never asks a runner; the server refreshes it.
   */
  snapshots?: Pick<RunnerSnapshots, "get">;
};

/** What the composition supplies with each runner, by its own rules. */
export type RunnerComposition = {
  settings: RunnerSettings;
  manifestMaxBytes: number | null;
  /**
   * Main's budget for an archive's checkout cleanup, where the runner is
   * this machine (main's 60 s); none where the runner's own transport
   * bounds it.
   */
  cleanupBudgetMs?: number;
};

export interface CheckoutDirectory extends Runners {
  engines(runnerId: string, liveInventory?: boolean): RunnerEngineCalls;
  managementList(includeCleared?: boolean): Promise<
    Array<
      import("../agents/remote/service.js").RunnerSummary & {
        isDefault: boolean;
        builtIn: boolean;
        capabilities: {
          revoke: boolean;
          rename: boolean;
          ideOpen: boolean;
          repositoryPicker: boolean;
        };
        updateMode: "self" | "with-dispatch";
        engineScope: import("@dispatch/shared").EngineScope;
        launchFields: Record<string, string>;
      }
    >
  >;
  for(placement: Placement): Runner & RunnerComposition;
}

const localDescription: RunnerDescription = {
  runnerId: LOCAL_RUNNER_ID,
  displayName: "Local",
  builtIn: true,
  build: { version: "" },
  protocol: RUNNER_WIRE_VERSION,
  engines: [],
  capabilities: {
    sources: { directory: true, repository: true, defaultBaseBranch: "" },
    repositoryPicker: true,
    revoke: false,
    rename: false,
    ideOpen: true,
    updateMode: "with-dispatch",
  },
};

export function checkoutRunners(
  runners: CheckoutCommandRunners,
  agent: CheckoutSession
): {
  directory: CheckoutDirectory;
  placement: Placement;
} {
  return {
    directory: runnerDirectory(runners, agent),
    placement: agent.placement,
  };
}

/**
 * Every runner by placement. A session's checkout operations need it bound
 * (`checkoutRunners`); runner-scoped operations, such as GitHub reads, do not.
 */
export function runnerDirectory(
  { remote, child, snapshots }: CheckoutCommandRunners,
  agent?: CheckoutSession
): CheckoutDirectory {
  const healthCache = new Map<
    string,
    {
      health: import("@dispatch/runner-protocol").RunnerHealth;
      healthReceivedAt: string;
    }
  >();
  const healthReads = new Map<
    string,
    { revision: string; at: number; pending?: Promise<void> }
  >();
  return {
    engines(runnerId, liveInventory = false) {
      return scopedEngineCalls(
        localEngineCalls(() => child?.()),
        remote,
        engineScopeForRunner(runnerId),
        liveInventory
      );
    },
    for(selected: Placement): Runner & RunnerComposition {
      const boundAgent =
        agent && samePlacement(selected, agent.placement) ? agent : undefined;
      if (samePlacement(selected, controllerPlacement))
        return Object.assign(
          createLocalCheckoutRunner(boundAgent, localDescription, child?.()),
          {
            settings: localRunnerSettings,
            manifestMaxBytes: null,
            cleanupBudgetMs: boundAgent?.repositorySource ? undefined : 60_000,
          }
        );

      const id = placementRunner(selected);
      return Object.assign(
        createEnrolledCheckoutRunner(
          remote,
          runnerIdToWire(id),
          boundAgent,
          () => {
            return (
              remote
                ?.runnerDescriptions?.()
                .find((runner) => runner.runnerId === id) ?? {
                runnerId: id,
                displayName: runnerIdToWire(id),
                build: { version: "" },
                protocol: RUNNER_WIRE_VERSION,
                engines: [],
                capabilities: {},
              }
            );
          }
        ),
        {
          settings: enrolledRunnerSettings(runnerIdToWire(id)),
          manifestMaxBytes: MAX_CHECKOUT_COMMAND_FILE_BYTES,
        }
      );
    },
    async managementList(includeCleared = false) {
      const entries = [
        {
          id: runnerIdToWire(LOCAL_RUNNER_ID),
          isDefault: true,
          status:
            "offline" as import("../agents/remote/service.js").RunnerStatus,
          name: "Local",
          engineScope: { runnerId: runnerIdToWire(LOCAL_RUNNER_ID) },
          launchFields: {},
          engineManagement: true as const,
          engineCapabilities: true as const,
          githubManagement: true as const,
          repositoryPicker: true as const,
        },
        ...((await remote?.list(includeCleared)) ?? []).map((runner) => ({
          ...runner,
          isDefault: false,
          engineScope: { runnerId: runner.id },
          launchFields: { runner: runner.id },
        })),
      ];
      return Promise.all(
        entries.map(async (raw) => {
          const description = this.for(
            placementOf(runnerIdFromWire(raw.id))
          ).describe();
          const advertised = description.capabilities;
          const entry = {
            ...raw,
            builtIn: description.builtIn ?? false,
            capabilities: {
              revoke: raw.status !== "revoked" && (advertised.revoke ?? true),
              rename: raw.status !== "revoked" && (advertised.rename ?? true),
              ideOpen: advertised.ideOpen ?? false,
              repositoryPicker:
                advertised.repositoryPicker ?? raw.repositoryPicker ?? false,
            },
            updateMode:
              advertised.updateMode === "with-dispatch"
                ? ("with-dispatch" as const)
                : ("self" as const),
          };
          if (entry.status === "pending" || entry.status === "revoked")
            return entry;
          const runner = this.for(placementOf(runnerIdFromWire(entry.id)));
          if (snapshots) {
            const reported = snapshots.get<RunnerHealthReport>(
              entry.id,
              "health"
            );
            return {
              ...entry,
              ...reported,
              status:
                runner.connection.state === "ready"
                  ? ("online" as const)
                  : ("offline" as const),
            };
          }
          const revision = JSON.stringify([
            runner.connection.state,
            runner.connection.epoch,
            runner.describe(),
          ]);
          let read = healthReads.get(entry.id);
          if (!read || read.revision !== revision) {
            read = { revision, at: 0 };
            healthReads.set(entry.id, read);
          }
          const current = read;
          if (!current.pending && Date.now() - current.at >= 30_000) {
            current.pending = (async () => {
              try {
                const reported = await runner.call(
                  "runner.health",
                  {},
                  { signal: AbortSignal.timeout(5_000) }
                );
                const health = parseRunnerHealth(reported);
                if (!health) throw new Error("Invalid runner health");
                const snapshot = {
                  health,
                  healthReceivedAt: new Date().toISOString(),
                };
                if (healthReads.get(entry.id) === current)
                  healthCache.set(entry.id, snapshot);
              } catch {
                /* Keep the last health report while a peer is away. */
              } finally {
                current.at = Date.now();
                current.pending = undefined;
              }
            })();
          }
          if (!healthCache.has(entry.id)) await current.pending;
          return {
            ...entry,
            ...healthCache.get(entry.id),
            status:
              runner.connection.state === "ready"
                ? ("online" as const)
                : ("offline" as const),
          };
        })
      );
    },
    list() {
      return [localDescription, ...(remote?.runnerDescriptions?.() ?? [])].map(
        (description) => ({
          description,
          placement: placementOf(description.runnerId),
        })
      );
    },
    defaultPlacement: () => controllerPlacement,
  } satisfies CheckoutDirectory;
}

export type RunnerHealthReport = {
  health: import("@dispatch/runner-protocol").RunnerHealth;
  healthReceivedAt: string;
};

/**
 * Ask a runner for its health and record it in the snapshot: the
 * server-driven refresh behind every runner list.
 */
export async function refreshRunnerHealth(
  runner: Pick<Runner, "call">,
  runnerId: string,
  snapshots: Pick<RunnerSnapshots, "set">
): Promise<void> {
  const reported = await runner.call(
    "runner.health",
    {},
    { signal: AbortSignal.timeout(5_000) }
  );
  const health = parseRunnerHealth(reported);
  if (!health) throw new Error("Invalid runner health");
  snapshots.set(runnerId, "health", {
    health,
    healthReceivedAt: new Date().toISOString(),
  } satisfies RunnerHealthReport);
}

/** Session operations select their carrier once; lifecycle callers use one Runner. */
export function sessionRunnerDirectory(
  { child, remote }: SessionRunners,
  launchWatch: { timeoutMs: number; pollMs: number }
) {
  const local = localSessionRunner(child, () => localDescription, launchWatch);
  const enrolled = new Map<string, SessionRunner>();
  return {
    for(placement: Placement): SessionRunner {
      if (samePlacement(placement, controllerPlacement)) return local;
      const id = runnerIdToWire(placementRunner(placement));
      let runner = enrolled.get(id);
      if (!runner) {
        runner = enrolledSessionRunner(
          remote,
          id,
          () =>
            remote
              ?.runnerDescriptions?.()
              .find((entry) => runnerIdToWire(entry.runnerId) === id) ?? {
              ...localDescription,
              runnerId: placementRunner(placement),
              displayName: id,
            }
        );
        enrolled.set(id, runner);
      }
      return runner;
    },
  };
}

export function terminalBackendFor(
  runners: CheckoutCommandRunners,
  agent: CheckoutSession
) {
  return typedTerminal(() =>
    runnerDirectory(runners, agent)
      .for(agent.placement)
      .open("terminal.open", {
        target: { session: sessionFromWire(agent.id) },
        cols: 80,
        rows: 24,
      })
  );
}

/** Default selection is directory policy; routes receive only an ordinary engine address. */
export function defaultEngineScope(runners: CheckoutCommandRunners) {
  return engineScopeForRunner(
    runnerIdToWire(placementRunner(runnerDirectory(runners).defaultPlacement()))
  );
}
