export {
  engineScopeKey,
  type EngineScope,
} from "@dispatch/runner-protocol/engine-management";
export type {
  RunnerHealth,
  RunnerEngine,
  GitHubStatus,
} from "@dispatch/runner-protocol";
export {
  githubCliMissing,
  githubDeviceUrl,
  isGitHubAccountIssue,
} from "@dispatch/runner-protocol";
export type {
  EngineInventoryEntry,
  EngineOperation,
  EngineOperationAck,
  EngineCapabilityOperation,
  EngineCapabilityResult,
  EngineSupportedAction,
} from "@dispatch/runner-protocol/engine-management";
export {
  ENGINE_INSTALL_COMMANDS,
  RUNNER_ENGINES,
} from "@dispatch/runner-protocol/engine-management";
export type {
  PluginEngine,
  PluginStatus,
} from "@dispatch/runner-protocol/plugin-engines";
export { PLUGIN_ENGINES } from "@dispatch/runner-protocol/plugin-engines";

import type {
  RunnerHealth,
  EngineInventoryEntry,
  RunnerUpdateView,
} from "./index.js";
export type RunnerStatus = "pending" | "online" | "offline" | "revoked";

export type RunnerUpdateState = "current" | "updating" | "needs_update";

export type RunnerUpdateDetail = {
  /** Agents still finishing work before the runner can update. */
  workingAgents?: number;
  /** Target version the runner is updating to, when known. */
  targetVersion?: string;
  /** Operator action required when automatic recovery cannot proceed. */
  manualAction?: "update_runner" | "update_server" | "retry_update";
};

export type RunnerView = {
  id: string;
  name: string;
  /** Default selection policy, independent of builtIn and connection status. */
  isDefault: boolean;
  /** For labelling only. Never select API paths, components or behaviour from this. */
  builtIn: boolean;
  capabilities: {
    revoke: boolean;
    rename: boolean;
    repositoryPicker: boolean;
    ideOpen: boolean;
  };
  status: RunnerStatus;
  updateState: RunnerUpdateState;
  updateDetail?: RunnerUpdateDetail;
  engineManagement?: boolean;
  engineCapabilities?: boolean;
  githubManagement?: boolean;
  repositoryPicker?: boolean;
  health?: RunnerHealth;
  healthReceivedAt?: string;
  connectionRefusal?: { reason: string; contract: number };
  update?: RunnerUpdateView & {
    software?: {
      version: string;
      upToDate: boolean;
      updateAvailable: boolean;
      command: string | null;
      blocked?:
        | {
            reason: "gh_missing" | "gh_too_old";
            ghVersion: string | null;
            minimum: string;
          }
        | { reason: "verification_failed" };
    };
  };
  automaticUpdates?: boolean;
  /** The runner's engines as last reported: live online, last known offline. */
  /** Null until an inventory has been reported; [] is a reported empty inventory. */
  engines?: EngineInventoryEntry[] | null;
  /** Management actions this runner takes. */
  actions?: Array<"rename" | "revoke">;
  /**
   * What the runner last reported beside its engines, stored by the server:
   * screens render from it instead of asking the runner when they open.
   */
  lastKnown?: {
    engineStatus?: EngineStatus[];
    plugins?: import("@dispatch/shared").PluginStatus[];
    github?: import("@dispatch/shared").GitHubStatus;
    reportedAt?: string;
  };
};

export type { EngineUpdateOperation } from "@dispatch/runner-protocol/engine-management";
import type { EngineUpdateOperation } from "@dispatch/runner-protocol/engine-management";

/**
 * An engine Dispatch can drive and whether this machine has its CLI. The
 * ACP adapters ship inside the Dispatch binary, so the CLI is the only
 * thing that can be missing, and it is the person's to install and sign
 * into. Read so a picker can say so before anyone launches an agent.
 */
export type EngineStatus = {
  id: string;
  label: string;
  installed: boolean;
  signedIn?: boolean | null;
  path: string | null;
  /** The CLI's own `--version`, reduced to the number; null when unknown. */
  version?: string | null;
  compatibilityError?: string;
  install: string;
  update?: {
    realPath: string | null;
    source: string;
    packageChannel?: string;
    migrationWarning?: string;
    canUpdate: boolean;
    reason: string;
    command: string;
    latestVersion: string | null;
    latestPending: boolean;
    available: boolean;
    operation?: EngineUpdateOperation | null;
  };
};
