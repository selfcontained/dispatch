import {
  CONTROLLER_CHANGED_REASON,
  WITH_CONTROLLER_MODE,
} from "./distribution.js";
export type RunnerUpdateAction = "update" | "retry";

export type RunnerUpdatePhaseView =
  /** The controller is readying the build; the runner hasn't been asked yet. */
  | "preparing"
  | "staging"
  | "settling"
  | "draining"
  /** Update now: turns are being interrupted and hosts stopped. */
  | "interrupting"
  | "resuming"
  | "switching"
  | "confirming"
  | "cancelling";

export type RunnerUpdateResultState =
  | "updated"
  | "rolled_back"
  | "deferred"
  /** The new build cannot adopt the running agents' hosts. */
  | "needs_idle";

/** Every reason an update can end with. */
export const RUNNER_UPDATE_RESULT_REASONS = [
  // An operator ended the wait, or let it run out.
  "drain_cancelled",
  "automatic_drain_cancelled",
  "drain_timeout",
  // The build was refused.
  "verify_failed",
  "downgrade",
  "suppressed",
  // The update was no longer wanted, or there was nothing to update.
  "automatic_disabled",
  CONTROLLER_CHANGED_REASON,
  "runner_newer",
  "revoked",
  // It didn't finish.
  "attach_unavailable",
  "boot_failed",
  "cancelled",
  "confirm_timeout",
  "download_failed",
  "force_timeout",
  "hold_lost",
  "identity_mismatch",
  "incompatible_handoff",
  "interrupted",
  "no_response",
  "operations_pending",
  "reattach_failed",
  "settle_timeout",
  "staging_timeout",
  "state_unsaved",
  "switch_timeout",
  "trial_interrupted",
  "unsupported",
] as const;
export type RunnerUpdateResultReason =
  (typeof RUNNER_UPDATE_RESULT_REASONS)[number];

/** Why the controller couldn't ready a build an operator asked for. */
export const RUNNER_UPDATE_PREPARATION_REASONS = [
  "no_artifact",
  "downloads_unverifiable",
  "download_unverified",
  "preparation_failed",
] as const;
export type RunnerUpdatePreparationReason =
  (typeof RUNNER_UPDATE_PREPARATION_REASONS)[number];

/** A runner's controller-driven update, as the runner list reports it. */
export type RunnerUpdateView = {
  mode?: "self" | typeof WITH_CONTROLLER_MODE;
  /** An update the controller can run now, and the action that starts it. */
  available?: { version: string; action: RunnerUpdateAction };
  attempt?: {
    id: string;
    phase: RunnerUpdatePhaseView;
    version?: string;
    agents?: number;
    /** New work for the runner waits: from staged until the attempt ends. */
    held?: boolean;
  };
  result?: {
    state: RunnerUpdateResultState;
    version?: string;
    /** A stable code; the client words it. */
    reason?: string;
    /** The runner's version floor, with reason `downgrade`. */
    floorVersion?: string;
    /** Automatic updates leave this build until an operator's Update. */
    automaticSkipped?: true;
  };
  /** Agents still on the previous build after a confirmed update. */
  previousBuildAgents?: number;
};
