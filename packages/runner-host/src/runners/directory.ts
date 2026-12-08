import { randomUUID } from "node:crypto";
import { lifecycleCarrier } from "./lifecycle.js";
import { waitsForStartup } from "./startup-window.js";
import { createHostSessionClient } from "./session-client.js";
import { runnerIdentities } from "./identity.js";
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
  parseRunnerHealth,
} from "@dispatch/runner-protocol";
import {
  mutationOutcome,
  RunnerCallError,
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
import type { RemoteRunnerService } from "./enrolled/service.js";
import { LOCAL_RUNNER_ID } from "./placement.js";
import { typedTerminal } from "../terminal.js";
import { createLocalCheckoutRunner, type CheckoutSession } from "./local.js";
export type { CheckoutSession } from "./local.js";
import { createEnrolledCheckoutRunner } from "./enrolled/checkout.js";
import type { RunnerSnapshots } from "./snapshots.js";

export type RunnerDirectoryPorts = {
  controllerMcpUrl?: (agentId: string, jobRunId?: string) => string;
  remote?: RemoteRunnerService;
  /** The local runner child, once the app has started it. */
  child?: () => Runner | undefined;
  /**
   * Where runners' last reports live. With it, listing runners reads health
   * from the snapshot and never asks a runner; the server refreshes it.
   */
  snapshots?: Pick<RunnerSnapshots, "get">;
};

export type CheckoutCommandRunners = RunnerDirectoryPorts | CheckoutDirectory;

/** What the composition supplies with each runner, by its own rules. */
export type RunnerComposition = {
  settings: RunnerSettings;
};

export interface CheckoutDirectory extends Runners {
  bind(agent: CheckoutSession): CheckoutDirectory;
  sessions(options: {
    timeoutMs: number;
    pollMs: number;
  }): ReturnType<typeof sessionRunnerDirectory>;
  permitsAgentMcp(runnerId: string): boolean;
  mcpUrl(
    placement: Placement,
    agentId: string,
    jobRunId?: string
  ): string | { local: { path: string } } | undefined;
  selfUpdate(runnerId: string): ReturnType<RemoteRunnerService["selfUpdate"]>;
  readyRunnerIds(): Promise<string[]>;
  engines(runnerId: string, liveInventory?: boolean): RunnerEngineCalls;
  managementList(includeCleared?: boolean): Promise<
    Array<
      import("./enrolled/service.js").RunnerSummary & {
        isDefault: boolean;
        builtIn: boolean;
        capabilities: {
          revoke: boolean;
          rename: boolean;
          ideOpen: boolean;
          repositoryPicker: boolean;
        };
        updateMode: "self" | "with-dispatch";
        engineScope: import("@dispatch/runner-protocol/engine-management").EngineScope;
        launchFields: Record<string, string>;
      }
    >
  >;
  for(placement: Placement): Runner & RunnerComposition;
}

function localDescription(): RunnerDescription {
  const identity = runnerIdentities.builtIn();
  if (!identity) throw new Error("The built-in runner is not registered.");
  return {
    runnerId: LOCAL_RUNNER_ID(),
    displayName: identity.name,
    builtIn: identity.builtIn,
    build: { version: "" },
    protocol: RUNNER_WIRE_VERSION,
    engines: [],
    capabilities: {
      sources: { directory: true, repository: true, defaultBaseBranch: "" },
      repositoryPicker: true,
      revoke: false,
      rename: false,
      ideOpen: true,
      updateMode: "with-controller",
    },
  };
}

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
  input: CheckoutCommandRunners,
  agent?: CheckoutSession
): CheckoutDirectory {
  if ("for" in input) return agent ? input.bind(agent) : input;
  const { remote, child: suppliedChild, snapshots, controllerMcpUrl } = input;
  const child = suppliedChild && (() => lifecycleCarrier(suppliedChild()));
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
  const resolveFor = (selected: Placement): Runner & RunnerComposition => {
    const boundAgent =
      agent && samePlacement(selected, agent.placement) ? agent : undefined;
    if (
      runnerIdentities.builtIn()?.id ===
      runnerIdToWire(placementRunner(selected))
    )
      return Object.assign(
        createLocalCheckoutRunner(boundAgent, localDescription(), child?.()),
        {
          settings: localRunnerSettings,
        }
      );

    const id = placementRunner(selected);
    return Object.assign(
      createEnrolledCheckoutRunner(
        remote,
        runnerIdToWire(id),
        boundAgent,
        () => {
          const description = remote
            ?.runnerDescriptions?.()
            .find((runner) => runner.runnerId === id) ?? {
            runnerId: id,
            displayName: runnerIdToWire(id),
            build: { version: "" },
            protocol: RUNNER_WIRE_VERSION,
            engines: [],
            capabilities: {},
          };
          // The operation-channel transport cannot launch an IDE.
          // A peer advertisement cannot grant access to controller-local tools.
          return {
            ...description,
            builtIn: runnerIdentities.current.runners.some(
              (identity) =>
                identity.id === runnerIdToWire(id) && identity.builtIn
            ),
            capabilities: {
              ...description.capabilities,
              ideOpen: false,
            },
          };
        }
      ),
      {
        settings: enrolledRunnerSettings(runnerIdToWire(id)),
      }
    );
  };

  return {
    bind(selectedAgent) {
      return runnerDirectory(input, selectedAgent);
    },
    sessions(options) {
      return sessionRunnerDirectory(
        {
          remote,
          child: child as SessionRunners["child"],
        },
        options
      );
    },
    permitsAgentMcp(id) {
      const identity = runnerIdentities.current.runners.find(
        (runner) => runner.id === id
      );
      if (identity?.revoked) return false;
      return identity?.builtIn ? true : (remote?.permitsAgentMcp(id) ?? false);
    },
    mcpUrl(placement, agentId, jobRunId) {
      const id = runnerIdToWire(placementRunner(placement));
      if (runnerIdentities.builtIn()?.id === id)
        return controllerMcpUrl?.(agentId, jobRunId);
      if (this.for(placement).describe().capabilities.localMcp)
        return {
          local: {
            path: jobRunId
              ? `/mcp/jobs/${jobRunId}/${agentId}`
              : `/mcp/${agentId}`,
          },
        };
      const origin = remote?.originFor(id);
      return (
        origin &&
        (jobRunId
          ? `${origin}/api/mcp/jobs/${jobRunId}/${agentId}`
          : `${origin}/api/mcp/${agentId}`)
      );
    },
    selfUpdate(id) {
      return remote?.selfUpdate(id);
    },
    async readyRunnerIds() {
      return (await this.list())
        .filter(
          ({ placement }) => this.for(placement).connection.state === "ready"
        )
        .map(({ placement }) => runnerIdToWire(placementRunner(placement)));
    },
    engines(runnerId, liveInventory = false) {
      return scopedEngineCalls(
        runnerIdentities.builtIn()
          ? localEngineCalls(() => child?.())
          : undefined,
        remote,
        engineScopeForRunner(runnerId),
        liveInventory
      );
    },
    for(selected: Placement): Runner & RunnerComposition {
      return waitsForStartup(
        resolveFor(selected),
        () => resolveFor(selected),
        registered(selected, { child, remote }),
        ["call", "open"]
      );
    },
    async managementList(includeCleared = false) {
      const builtin = runnerIdentities.builtIn();
      const entries = [
        ...(builtin
          ? [
              {
                id: builtin.id,
                isDefault: false,
                status: builtin.revoked
                  ? ("revoked" as const)
                  : ("offline" as const),
                name: builtin.name,
                engineScope: { runnerId: builtin.id },
                launchFields: { runner: builtin.id },
                engineManagement: true as const,
                engineCapabilities: true as const,
                githubManagement: true as const,
                repositoryPicker: true as const,
              },
            ]
          : []),
        ...((await remote?.list(includeCleared)) ?? []).map((runner) => ({
          ...runner,
          isDefault: false,
          engineScope: { runnerId: runner.id },
          launchFields: { runner: runner.id },
        })),
      ]
        .map((entry) => ({
          ...entry,
          isDefault: entry.id === runnerIdentities.current.defaultRunnerId,
        }))
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
      return Promise.all(
        entries.map(async (raw) => {
          const runner = this.for(placementOf(runnerIdFromWire(raw.id)));
          const description = runner.describe();
          const advertised = description.capabilities;
          const entry = {
            ...raw,
            engineManagement:
              runner.connection.state === "ready" && raw.engineManagement,
            engineCapabilities:
              runner.connection.state === "ready"
                ? raw.engineCapabilities
                : undefined,
            githubManagement:
              runner.connection.state === "ready" && raw.githubManagement,
            builtIn: description.builtIn ?? false,
            capabilities: {
              revoke: raw.status !== "revoked" && (advertised.revoke ?? true),
              rename: raw.status !== "revoked" && (advertised.rename ?? true),
              ideOpen: advertised.ideOpen ?? false,
              repositoryPicker:
                advertised.repositoryPicker ?? raw.repositoryPicker ?? false,
            },
            updateMode:
              advertised.updateMode === "with-controller"
                ? ("with-dispatch" as const)
                : ("self" as const),
          };
          if (entry.status === "pending" || entry.status === "revoked")
            return entry;
          if (snapshots) {
            const reported = snapshots.get<RunnerHealthReport>(
              entry.id,
              "health"
            );
            return {
              ...entry,
              ...reported,
              status:
                runner.connection.state === "ready" &&
                healthReportFresh(reported)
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
              runner.connection.state === "ready" &&
              healthReportFresh(healthCache.get(entry.id))
                ? ("online" as const)
                : ("offline" as const),
          };
        })
      );
    },
    list() {
      return [
        ...(runnerIdentities.builtIn() ? [localDescription()] : []),
        ...(remote?.runnerDescriptions?.() ?? []),
      ].map((description) => ({
        description,
        placement: placementOf(description.runnerId),
      }));
    },
    defaultPlacement: () => runnerIdentities.defaultPlacement(),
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
  const local = localSessionRunner(
    () => child?.(),
    () => localDescription(),
    launchWatch
  );
  const enrolled = new Map<string, SessionRunner>();
  return {
    client: createHostSessionClient,
    async writerSessions() {
      const identity = runnerIdentities.builtIn();
      if (!identity) return [];
      const result = await local.call("session.list", { owner: null });
      return result.sessions
        .filter((entry) => entry.state === "live")
        .map((entry) => entry.session);
    },
    for(placement: Placement): SessionRunner {
      const resolved = resolveSession(placement);
      return waitsForStartup(
        resolved,
        () => resolved,
        registered(placement, { child, remote }),
        ["call", "open", "openStream"]
      );
    },
  };
  function resolveSession(placement: Placement): SessionRunner {
    if (
      runnerIdentities.builtIn()?.id ===
      runnerIdToWire(placementRunner(placement))
    )
      return local;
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
            build: { version: "" },
            protocol: RUNNER_WIRE_VERSION,
            engines: [],
            capabilities: {},
            runnerId: placementRunner(placement),
            displayName: id,
          }
      );
      enrolled.set(id, runner);
    }
    return runner;
  }
}

/**
 * Only a runner Dispatch knows, has not revoked, and this directory has a
 * carrier for (the child port, or the enrolled service) can still arrive.
 */
function registered(
  placement: Placement,
  carriers: { child?: unknown; remote?: unknown }
): boolean {
  const id = runnerIdToWire(placementRunner(placement));
  const carrier =
    runnerIdentities.builtIn()?.id === id ? carriers.child : carriers.remote;
  return (
    carrier !== undefined &&
    runnerIdentities.current.runners.some(
      (runner) => runner.id === id && !runner.revoked
    )
  );
}

export function terminalBackendFor(
  runners: CheckoutCommandRunners,
  agent: CheckoutSession
) {
  return typedTerminal(async () => {
    const runner = runnerDirectory(runners, agent).for(agent.placement);
    const request = {
      target: { session: sessionFromWire(agent.id) },
      cols: 80,
      rows: 24,
      requestId: randomUUID(),
    };
    const outcome = await mutationOutcome(
      runner.open("terminal.open", request),
      (signal) => runner.open("terminal.open", request, { signal })
    );
    if (outcome.outcome === "unknown_outcome") {
      throw new RunnerCallError({
        code: "unavailable",
        message:
          "Terminal connection was lost while opening. Retry to open a new terminal.",
      });
    }
    return outcome.value;
  });
}

/** Default selection is directory policy; routes receive only an ordinary engine address. */
export function defaultEngineScope(runners: CheckoutCommandRunners) {
  return engineScopeForRunner(
    runnerIdToWire(placementRunner(runnerDirectory(runners).defaultPlacement()))
  );
}

export async function loadRunnerDirectory(
  pool: import("pg").Pool
): Promise<void> {
  await runnerIdentities.load(pool);
}

/** Whether this runner advertises arbitrary folder sources. */
export function supportsDirectory(
  placement: Placement,
  runners: CheckoutCommandRunners = {}
): boolean {
  return (
    runnerDirectory(runners).for(placement).describe().capabilities.sources
      ?.directory === true
  );
}

/** A live socket alone does not establish runner liveness, on either carrier. */
export function healthReportFresh(
  report: RunnerHealthReport | undefined,
  now = Date.now()
): boolean {
  return !!report && now - Date.parse(report.healthReceivedAt) < 90_000;
}
