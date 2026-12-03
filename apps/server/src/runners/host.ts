import { createRunnerDirectory } from "@dispatch/runner-host";
import {
  readPrivate,
  writeAtomic,
  syncDirectory,
} from "../update-recovery/files.js";
import { runnerPluginChecker } from "../routes/plugin.js";
import { engineStatusPresentation } from "../agents/engine-update-operations.js";
const host = createRunnerDirectory({
  privateState: { readPrivate, writeAtomic, syncDirectory },
  engines: { runnerPluginChecker, engineStatusPresentation },
});
export const runnerIdForPlacement = host.runnerIdForPlacement;
export const defaultRunnerId = host.defaultRunnerId;
export const refreshRunnerHealth = host.refreshRunnerHealth;
export const runnerDirectory = host.runnerDirectory;
export const defaultEngineScope = host.defaultEngineScope;
export const loadRunnerDirectory = host.loadRunnerDirectory;
export const createRunnerLifecycle = host.createRunnerLifecycle;
export const engineScopeForRunner = host.engineScopeForRunner;
export const createManagedRunnerDirectory = host.createManagedRunnerDirectory;
export const fileRunnerHoldStore = host.fileRunnerHoldStore;
export const createRunnerUpdateHolds = host.holds;
export const fileRunnerUpdateStore = host.fileRunnerUpdateStore;
export const createRunnerUpdateCoordinator = host.updates;
export const createEngineManager = host.engines;
export const placementForRunner = host.placementForRunner;
export const createRunnerSnapshots = host.snapshots;
export const runnerReports = host.runnerReports;
export const snapshotRunnerId = host.snapshotRunnerId;
export const defaultRunnerPlacement = host.defaultRunnerPlacement;
export const identityKey = host.identityKey;
export const inferProjectRepository = host.inferProjectRepository;
export const supportsDirectory = host.supportsDirectory;
export const checkoutRunners = host.checkoutRunners;
export const isOnRunner = host.isOnRunner;
export const placementFromRow = host.placementFromRow;
export const terminalBackendFor = host.terminalBackendFor;
export const createRemoteEventInbox = host.eventInbox;
export const repositoryRecord = host.repositoryRecord;
export const parseRepositoryTarget = host.parseRepositoryTarget;
export const projectRepositoryUrl = host.projectRepositoryUrl;
export { RunnerResumeRefused } from "@dispatch/runner-host";
export { RunnerRevoked } from "@dispatch/runner-host";
export { RunnerUpdateFenced } from "@dispatch/runner-host";
export const createRunnerHostRecycler = host.hostRecycler;
export const createRunnerForceSessions = host.forceSessions;
export { RunnerAcknowledgementLost } from "@dispatch/runner-host";
export { RunnerUnavailable } from "@dispatch/runner-host";
export const defaultRunnerSettings = host.defaultRunnerSettings;
export const namespaced = host.namespaced;
export const SESSION_REPOSITORY_SQL = host.SESSION_REPOSITORY_SQL;
export const sessionRepositoryKey = host.sessionRepositoryKey;
export const PROJECT_IDENTITY_SQL = host.PROJECT_IDENTITY_SQL;
export const projectIdentities = host.projectIdentities;
export const repositoryKey = host.repositoryKey;
export { RunnerCapabilityUnavailable } from "@dispatch/runner-host";
export const withSessionFileBlob = host.withSessionFileBlob;
export const sessionFileBlob = host.sessionFileBlob;
export const sessionFileBytesBlob = host.sessionFileBytesBlob;
export const takeSessionFileBytes = host.takeSessionFileBytes;
export const readSessionFileBlob = host.readSessionFileBlob;

export const runnerResumeAgentSchema = host.runnerResumeAgentSchema;
export { RunnerUpdateIneligible } from "@dispatch/runner-host";
export { RunnerRequestError } from "@dispatch/runner-host";
export const unavailableEngineCalls = host.unavailableEngineCalls;
export const RUNNER_INSTALL_PATH = host.RUNNER_INSTALL_PATH;
export const RUNNER_LISTENER_INSTALL_PATH = host.RUNNER_LISTENER_INSTALL_PATH;
export const RUNNER_LISTENER_ORIGIN_HEADER = host.RUNNER_LISTENER_ORIGIN_HEADER;
export const HISTORY_IDENTITY_SQL = host.HISTORY_IDENTITY_SQL;
export const historyProjectFields = host.historyProjectFields;
export const sessionHostChannel = host.sessionHostChannel;
export { RunnerHostGone } from "@dispatch/runner-host";
export const isUpdateAcknowledgementLost = host.isUpdateAcknowledgementLost;
export type { CheckoutCommandRunners } from "@dispatch/runner-host";
export type { ConfirmedRunnerUpdate } from "@dispatch/runner-host";
export type { RunnerHostRecycleProgress } from "@dispatch/runner-host";
export type { HeldLaunch } from "@dispatch/runner-host";
export type { RunnerUpdateHoldsService as RunnerUpdateHolds } from "@dispatch/runner-host";
export type { CheckoutSession } from "@dispatch/runner-host";
export type { RunnerSettings } from "@dispatch/runner-host";
export type { RepositoryTarget } from "@dispatch/runner-host";
export type { EngineCalls } from "@dispatch/runner-host";
export type { ProjectIdentity } from "@dispatch/runner-host";
export type { RunnerWriterFence } from "@dispatch/runner-host";
export type { SessionFileSource } from "@dispatch/runner-host";
export type { SessionFileBlob } from "@dispatch/runner-host";
export type { RunnerResumeAgent } from "@dispatch/runner-host";
export type { RunnerUpdateCoordinatorService as RunnerUpdateCoordinator } from "@dispatch/runner-host";
export type { RunnerAdministration } from "@dispatch/runner-host";
export type { EngineScope } from "@dispatch/runner-host";
export type { RunnerSnapshotsService as RunnerSnapshots } from "@dispatch/runner-host";
export type { EngineManagerService as EngineManager } from "@dispatch/runner-host";
export type { CheckoutDirectory } from "@dispatch/runner-host";
export type { RemoteEventInboxService as RemoteEventInbox } from "@dispatch/runner-host";
export type { HostSessionClient } from "@dispatch/runner-host";
export type { HostQuiesceLease } from "@dispatch/runner-host";
export type { RunnerForceSessionsService as RunnerForceSessions } from "@dispatch/runner-host";
export type { RunnerHostRecyclerService as RunnerHostRecycler } from "@dispatch/runner-host";

export const storedLocation: import("@dispatch/runner-host").StoredLocationKey =
  host.storedLocation;
export const sessionFolderLocation = host.sessionFolderLocation;
export const sessionLaunchTarget = host.sessionLaunchTarget;
export const targetPlacement = host.targetPlacement;
export const defaultSavedTarget = host.defaultSavedTarget;
export const resolveSavedTarget = host.resolveSavedTarget;
export const savedLaunchTarget = host.savedLaunchTarget;
export const normalizeSavedDirectory = host.normalizeSavedDirectory;
export const mapSavedLocation = host.mapSavedLocation;
export const requestedRunnerPlacement = host.requestedRunnerPlacement;
export type { Location, SavedTarget } from "@dispatch/runner-host";

export const recordedCheckoutDirectory = host.recordedCheckoutDirectory;
export const resolveLaunchLocation = host.resolveLaunchLocation;
export type { WorkspaceTargetAgent } from "@dispatch/runner-host";

export const { isPromptSource, isPromptImageMimeType, systemPromptSource } =
  host;
export type {
  PromptSource,
  PromptImage,
  QueuedPrompt,
  PromptOptions,
} from "@dispatch/runner-host";
