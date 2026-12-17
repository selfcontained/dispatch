import {
  configuredRunner,
  type RemoteRunnerService,
} from "./enrolled/service.js";
import { runnerDirectory, type RunnerDirectoryPorts } from "./directory.js";

export * from "./errors.js";
export {
  RUNNER_INSTALL_PATH,
  RUNNER_LISTENER_INSTALL_PATH,
  RUNNER_PREPARATION_RETRY_MESSAGE,
} from "./enrolled/service.js";
export type { RunnerSummary, RunnerUpdateEvent } from "./enrolled/service.js";

/** Enrollment and update administration, with no session/engine carrier access. */
export type RunnerAdministration = Pick<
  RemoteRunnerService,
  | "list"
  | "rename"
  | "createRegistration"
  | "reissueRegistration"
  | "clearRevoked"
  | "revoke"
  | "artifactEndpoint"
  | "listenerOrigin"
  | "listenerPort"
  | "listenerInstall"
  | "addresses"
  | "connectCommand"
  | "createConnectRequest"
  | "pollConnectRequest"
  | "listConnectRequests"
  | "approveConnectRequest"
  | "denyConnectRequest"
  | "automaticUpdates"
  | "setAutomaticUpdates"
  | "onUpcall"
  | "onConnectionChange"
  | "onInventory"
  | "onUpdateStatus"
  | "connectionEpoch"
  | "connectedRunnerIds"
  | "isRegistered"
  | "updateIdle"
  | "selfUpdate"
  | "offerUpdate"
  | "fenceUpdate"
  | "activateUpdate"
  | "confirmUpdate"
  | "cancelUpdate"
  | "close"
> & { start(): Promise<void> };

/** Only this composition can wire enrollment's private carrier into the directory. */
export function createManagedRunnerDirectory(
  enrollment: Parameters<typeof configuredRunner>[0],
  ports: Omit<RunnerDirectoryPorts, "remote">
) {
  const service = configuredRunner(enrollment);
  const directory = runnerDirectory({ ...ports, remote: service });
  const management: RunnerAdministration | undefined =
    service &&
    (Object.assign(
      Object.fromEntries(
        [
          "list",
          "rename",
          "createRegistration",
          "reissueRegistration",
          "clearRevoked",
          "revoke",
          "artifactEndpoint",
          "listenerOrigin",
          "listenerPort",
          "listenerInstall",
          "addresses",
          "connectCommand",
          "createConnectRequest",
          "pollConnectRequest",
          "listConnectRequests",
          "approveConnectRequest",
          "denyConnectRequest",
          "automaticUpdates",
          "setAutomaticUpdates",
          "onUpcall",
          "onConnectionChange",
          "onInventory",
          "onUpdateStatus",
          "connectionEpoch",
          "connectedRunnerIds",
          "isRegistered",
          "updateIdle",
          "selfUpdate",
          "offerUpdate",
          "fenceUpdate",
          "activateUpdate",
          "confirmUpdate",
          "cancelUpdate",
          "close",
        ].map((method) => [
          method,
          (service[method as keyof RemoteRunnerService] as Function).bind(
            service
          ),
        ])
      ),
      { start: () => service.startEnrolled() }
    ) as RunnerAdministration);
  return { directory, management };
}
