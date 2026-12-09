/** Existing runner-host public composition, configured with application test ports. */
import "../setup-runner-identity.js";
import {
  createRunnerDirectory,
  type RunnerDirectory,
} from "@dispatch/runner-host";
import {
  placementOf,
  runnerIdFromWire,
} from "@dispatch/runner-protocol/contract";
import { hostEnginePorts, hostPrivateState } from "./runner-host-ports.js";
const directory = createRunnerDirectory({
  privateState: hostPrivateState,
  engines: hostEnginePorts,
});
export const {
  isPromptSource,
  isPromptImageMimeType,
  systemPromptSource,
  recordedCheckoutDirectory,
  resolveLaunchLocation,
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
  RUNNER_INSTALL_PATH,
  RUNNER_LISTENER_INSTALL_PATH,
  checkoutRunners,
  defaultEngineScope,
  defaultRunnerId,
  defaultRunnerPlacement,
  defaultRunnerSettings,
  engineScopeForRunner,
  fileRunnerHoldStore,
  fileRunnerUpdateStore,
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
} = directory;
/** The built-in registration explicitly seeded by setup-runner-identity. */
export const controllerPlacement = () => placementOf(runnerIdFromWire("local"));
export type RunnerDirectoryPorts = Exclude<
  NonNullable<Parameters<RunnerDirectory["runnerDirectory"]>[0]>,
  import("@dispatch/runner-host").CheckoutDirectory
>;

/** Fixture composition through existing public metadata and client adapters. */
export const localRunnerSettings = runnerDirectory({}).for(
  controllerPlacement()
).settings;
export const enrolledRunnerSettings = (runnerId: string) =>
  runnerDirectory({}).for(placementForRunner(runnerId)).settings;
export const localEngineCalls = (
  child: NonNullable<RunnerDirectoryPorts["child"]>
) => runnerDirectory({ child }).engines(localRunnerSettings.runnerId);

import type {
  RunnerHostPorts,
  RunnerUpdateHoldsService,
} from "@dispatch/runner-host";
export type EnrolledFixture = NonNullable<RunnerDirectoryPorts["remote"]>;
export type RunnerUpdateHolds = RunnerUpdateHoldsService;
export type RunnerHoldState = Awaited<
  ReturnType<NonNullable<RunnerHostPorts["holds"]>["store"]["read"]>
>;
export const createTestRunnerHolds = (
  holds: NonNullable<RunnerHostPorts["holds"]>
) =>
  createRunnerDirectory({
    privateState: hostPrivateState,
    engines: hostEnginePorts,
    holds,
  }).holds!;

export type EngineManagerOptions = NonNullable<
  RunnerHostPorts["engineManager"]
> &
  RunnerHostPorts["engines"];
export const createTestEngineManager = (
  engineManager: NonNullable<RunnerHostPorts["engineManager"]>
) =>
  createRunnerDirectory({
    privateState: hostPrivateState,
    engines: hostEnginePorts,
    engineManager,
  }).engines!;
export const createTestSnapshots = (
  pool: NonNullable<RunnerHostPorts["snapshots"]>["pool"],
  logger?: NonNullable<RunnerHostPorts["snapshots"]>["logger"]
) =>
  createRunnerDirectory({
    privateState: hostPrivateState,
    engines: hostEnginePorts,
    snapshots: { pool, logger },
  }).snapshots!;

/** Public update composition for app orchestration fixtures. */
export type TestRunnerUpdateOptions = NonNullable<RunnerHostPorts["updates"]>;
export type TestRunnerUpdateRecord = Awaited<
  ReturnType<TestRunnerUpdateOptions["store"]["read"]>
>[number];
export type TestRunnerUpdateEvent = Parameters<
  Parameters<TestRunnerUpdateOptions["service"]["onUpdateStatus"]>[0]
>[0];
export const createTestRunnerUpdates = (updates: TestRunnerUpdateOptions) =>
  createRunnerDirectory({
    privateState: hostPrivateState,
    engines: hostEnginePorts,
    updates,
  }).updates!;

// Authority/retirement fixtures exercise the same server-owned runner port.
import { runnerHttpsListener } from "../../src/runners/https-listener.js";
import { createRunnerArtifactSource } from "../../src/server/runner-artifacts.js";
const testRunnerBuild = { revision: null, version: "", compiled: false };
export const testRunnerListener = runnerHttpsListener({
  build: testRunnerBuild,
  artifacts: () =>
    createRunnerArtifactSource({ ...testRunnerBuild, revision: "" }),
});

export {
  HISTORY_IDENTITY_SQL,
  PROJECT_IDENTITY_SQL,
  SESSION_REPOSITORY_SQL,
} from "../../src/runners/repository-sql.js";
