import {
  isPromptSource,
  isPromptImageMimeType,
  systemPromptSource,
} from "./prompt-source.js";
import {
  recordedCheckoutDirectory,
  resolveLaunchLocation,
} from "./workspace-metadata.js";
import {
  storedLocation,
  sessionFolderLocation,
  sessionLaunchTarget,
  targetPlacement,
  defaultSavedTarget,
  resolveSavedTarget,
  savedLaunchTarget,
  normalizeSavedDirectory,
  mapSavedLocation,
  requestedRunnerPlacement,
} from "./runners/saved-location.js";
import { EngineManager } from "./agents/remote/engine-manager.js";
import { HISTORY_IDENTITY_SQL } from "./runners/repository-identity.js";
import { PROJECT_IDENTITY_SQL } from "./runners/repository-identity.js";
import { RUNNER_INSTALL_PATH } from "./runners/management.js";
import { RUNNER_LISTENER_INSTALL_PATH } from "./runners/management.js";
import { RUNNER_PREPARATION_RETRY_MESSAGE } from "./runners/management.js";
import { RemoteEventInbox } from "./agents/remote/event-inbox.js";
import { RunnerForceSessions } from "./agents/remote/force-sessions.js";
import { RunnerHostRecycler } from "./agents/remote/host-recycler.js";
import { RunnerSnapshots } from "./runners/snapshots.js";
import { RunnerUpdateCoordinator } from "./agents/remote/update-coordinator.js";
import { RunnerUpdateHolds } from "./agents/remote/update-hold.js";
export { RunnerUpdateIneligible } from "./agents/remote/update-coordinator.js";
import { SESSION_REPOSITORY_SQL } from "./runners/repository-identity.js";
import { checkoutRunners } from "./runners/directory.js";
import { createManagedRunnerDirectory } from "./runners/management.js";
import { createRunnerLifecycle } from "./runners/lifecycle.js";
import { defaultEngineScope } from "./runners/directory.js";
import { defaultRunnerId } from "./runners/placement.js";
import { defaultRunnerPlacement } from "./runners/placement.js";
import { defaultRunnerSettings } from "./runners/settings-namespace.js";
import { engineScopeForRunner } from "./runners/placement.js";
import { fileRunnerHoldStore } from "./agents/remote/update-hold.js";
import { fileRunnerUpdateStore } from "./agents/remote/update-coordinator.js";
import { historyProjectFields } from "./runners/repository-identity.js";
import { identityKey } from "./runners/repository-identity.js";
import { inferProjectRepository } from "./agents/remote/repository.js";

import { isOnRunner } from "./runners/placement.js";
import { isUpdateAcknowledgementLost } from "./runners/session-client.js";
import { loadRunnerDirectory } from "./runners/directory.js";
import { namespaced } from "./runners/settings-namespace.js";
import { parseRepositoryTarget } from "./agents/remote/repository.js";
import { placementForRunner } from "./runners/placement.js";
import { placementFromRow } from "./runners/placement.js";
import { projectIdentities } from "./runners/repository-identity.js";
import { projectRepositoryUrl } from "./agents/remote/repository.js";
import { readSessionFileBlob } from "./runners/session-files.js";
import { refreshRunnerHealth } from "./runners/directory.js";
import { repositoryKey } from "./runners/repository-identity.js";
import { repositoryRecord } from "./runners/repository-identity.js";
import { runnerDirectory } from "./runners/directory.js";
import { runnerIdForPlacement } from "./runners/placement.js";
import { runnerReports } from "./runners/snapshots.js";
import { runnerResumeAgentSchema } from "./resume-schema.js";
import { sessionFileBlob } from "./runners/session-files.js";
import { sessionFileBytesBlob } from "./runners/session-files.js";
import { sessionHostChannel } from "./runners/session.js";
import { sessionRepositoryKey } from "./runners/repository-identity.js";
import { snapshotRunnerId } from "./runners/snapshots.js";
import { supportsDirectory } from "./runners/directory.js";
import { takeSessionFileBytes } from "./runners/session-files.js";
import { terminalBackendFor } from "./runners/directory.js";
import { unavailableEngineCalls } from "./runners/engine-calls.js";
import { withSessionFileBlob } from "./runners/session-files.js";
import type { PrivateStatePort, EnginePorts } from "./ports.js";
export {
  RunnerUnavailable,
  RunnerHostGone,
  RunnerUpdateFenced,
  RunnerAcknowledgementLost,
  RunnerCapabilityUnavailable,
  RunnerResumeRefused,
  RunnerRevoked,
  RunnerRequestError,
} from "./runners/errors.js";
export type { CheckoutCommandRunners } from "./runners/directory.js";
export type { CheckoutDirectory } from "./runners/directory.js";
export type { CheckoutSession } from "./runners/directory.js";
export type { ConfirmedRunnerUpdate } from "./agents/remote/host-recycler.js";
export type { EngineCalls } from "./runners/engine-calls.js";
export type EngineManagerService = Pick<
  import("./agents/remote/engine-manager.js").EngineManager,
  keyof import("./agents/remote/engine-manager.js").EngineManager
>;
export type { EngineScope } from "./agents/remote/engine-manager.js";
export type { HeldLaunch } from "./agents/remote/update-hold.js";
export type { HostQuiesceLease } from "./runners/session-client.js";
export type { HostSessionClient } from "./runners/session-client.js";
export type { ProjectIdentity } from "./runners/repository-identity.js";
export type RemoteEventInboxService = Pick<
  import("./agents/remote/event-inbox.js").RemoteEventInbox,
  keyof import("./agents/remote/event-inbox.js").RemoteEventInbox
>;
export type { RepositoryTarget } from "./agents/remote/repository.js";
export type { RunnerAdministration } from "./runners/management.js";
export type RunnerForceSessionsService = Pick<
  import("./agents/remote/force-sessions.js").RunnerForceSessions,
  keyof import("./agents/remote/force-sessions.js").RunnerForceSessions
>;
export type { RunnerHostRecycleProgress } from "./agents/remote/host-recycler.js";
export type RunnerHostRecyclerService = Pick<
  import("./agents/remote/host-recycler.js").RunnerHostRecycler,
  keyof import("./agents/remote/host-recycler.js").RunnerHostRecycler
>;
export type { RunnerResumeAgent } from "./resume-schema.js";
export type { RunnerSettings } from "./runners/settings-namespace.js";
export type RunnerSnapshotsService = Pick<
  import("./runners/snapshots.js").RunnerSnapshots,
  keyof import("./runners/snapshots.js").RunnerSnapshots
>;
export type RunnerUpdateCoordinatorService = Pick<
  import("./agents/remote/update-coordinator.js").RunnerUpdateCoordinator,
  keyof import("./agents/remote/update-coordinator.js").RunnerUpdateCoordinator
>;
export type RunnerUpdateHoldsService = Pick<
  import("./agents/remote/update-hold.js").RunnerUpdateHolds,
  keyof import("./agents/remote/update-hold.js").RunnerUpdateHolds
>;
export type { RunnerWriterFence } from "./runners/lifecycle.js";
export type { SessionFileBlob } from "./runners/session-files.js";
export type { SessionFileSource } from "./runners/session-files.js";
export type { Runner } from "@dispatch/runner-protocol/contract";
export type RunnerHostPorts = {
  privateState: PrivateStatePort;
  engines: EnginePorts;
  engineManager?: Omit<
    ConstructorParameters<typeof EngineManager>[0],
    keyof EnginePorts
  >;
  eventInbox?: ConstructorParameters<typeof RemoteEventInbox>[0];
  forceSessions?: ConstructorParameters<typeof RunnerForceSessions>[0];
  hostRecycler?: ConstructorParameters<typeof RunnerHostRecycler>[0];
  snapshots?: {
    pool: ConstructorParameters<typeof RunnerSnapshots>[0];
    logger?: ConstructorParameters<typeof RunnerSnapshots>[1];
  };
  updates?: ConstructorParameters<typeof RunnerUpdateCoordinator>[0];
  holds?: ConstructorParameters<typeof RunnerUpdateHolds>[0];
  lifecycle?: Parameters<typeof createRunnerLifecycle>[0];
  management?: {
    enrollment: Parameters<typeof createManagedRunnerDirectory>[0];
    directory: Parameters<typeof createManagedRunnerDirectory>[1];
  };
};
export function createRunnerDirectory(ports: RunnerHostPorts) {
  return {
    engines: ports.engineManager
      ? (new EngineManager({
          ...ports.engines,
          ...ports.engineManager,
        }) as EngineManagerService)
      : undefined,
    eventInbox: ports.eventInbox
      ? (new RemoteEventInbox(ports.eventInbox) as RemoteEventInboxService)
      : undefined,
    forceSessions: ports.forceSessions
      ? (new RunnerForceSessions(
          ports.forceSessions
        ) as RunnerForceSessionsService)
      : undefined,
    hostRecycler: ports.hostRecycler
      ? (new RunnerHostRecycler(
          ports.hostRecycler
        ) as RunnerHostRecyclerService)
      : undefined,
    snapshots: ports.snapshots
      ? (new RunnerSnapshots(
          ports.snapshots.pool,
          ports.snapshots.logger
        ) as RunnerSnapshotsService)
      : undefined,
    updates: ports.updates
      ? (new RunnerUpdateCoordinator(
          ports.updates
        ) as RunnerUpdateCoordinatorService)
      : undefined,
    holds: ports.holds
      ? (new RunnerUpdateHolds(ports.holds) as RunnerUpdateHoldsService)
      : undefined,
    lifecycle: ports.lifecycle
      ? createRunnerLifecycle(ports.lifecycle)
      : undefined,
    management: ports.management
      ? createManagedRunnerDirectory(
          ports.management.enrollment,
          ports.management.directory
        )
      : undefined,
    isPromptSource,
    isPromptImageMimeType,
    systemPromptSource,
    recordedCheckoutDirectory,
    resolveLaunchLocation,
    storedLocation: storedLocation as typeof storedLocation,
    sessionFolderLocation,
    sessionLaunchTarget,
    targetPlacement,
    defaultSavedTarget,
    resolveSavedTarget,
    savedLaunchTarget,
    normalizeSavedDirectory,
    mapSavedLocation,
    requestedRunnerPlacement,
    HISTORY_IDENTITY_SQL,
    PROJECT_IDENTITY_SQL,
    RUNNER_INSTALL_PATH,
    RUNNER_LISTENER_INSTALL_PATH,
    RUNNER_PREPARATION_RETRY_MESSAGE,
    SESSION_REPOSITORY_SQL,
    checkoutRunners,
    defaultEngineScope,
    defaultRunnerId,
    defaultRunnerPlacement,
    defaultRunnerSettings,
    engineScopeForRunner,
    fileRunnerHoldStore: (
      file: string,
      logger?: Parameters<typeof fileRunnerHoldStore>[1]
    ) => fileRunnerHoldStore(file, logger, ports.privateState),
    fileRunnerUpdateStore: (
      file: string,
      logger?: Parameters<typeof fileRunnerUpdateStore>[1]
    ) => fileRunnerUpdateStore(file, logger, ports.privateState),
    historyProjectFields,
    identityKey,
    inferProjectRepository,
    isOnRunner,
    isUpdateAcknowledgementLost,
    loadRunnerDirectory,
    namespaced,
    parseRepositoryTarget,
    placementForRunner,
    placementFromRow,
    projectIdentities,
    projectRepositoryUrl,
    readSessionFileBlob,
    refreshRunnerHealth,
    repositoryKey,
    repositoryRecord,
    runnerDirectory,
    runnerIdForPlacement,
    runnerReports,
    runnerResumeAgentSchema,
    sessionFileBlob,
    sessionFileBytesBlob,
    sessionHostChannel,
    sessionRepositoryKey,
    snapshotRunnerId,
    supportsDirectory,
    takeSessionFileBytes,
    terminalBackendFor,
    unavailableEngineCalls,
    withSessionFileBlob,
  };
}

export type RunnerDirectory = ReturnType<typeof createRunnerDirectory>;

export type { Location, SavedTarget } from "./runners/saved-location.js";

export type { WorkspaceTargetAgent } from "./workspace-metadata.js";

export type StoredLocationKey = typeof storedLocation;

export type {
  PromptSource,
  PromptImage,
  QueuedPrompt,
  PromptOptions,
} from "./prompt-source.js";

export type { RunnerLifecycle } from "./runners/lifecycle.js";

export type {
  RunnerListenerFactory,
  RunnerListener,
  RunnerListenerContext,
} from "./runners/enrolled/service.js";

export { Carrier as RunnerTunnelCarrier } from "@dispatch/runner-client/transport/websocket";
export { tunnelProtocol as runnerTunnelProtocol } from "@dispatch/runner-client/transport/tunnel";

export type { Clock as RunnerTunnelClock } from "@dispatch/runner-client/transport/websocket";
