/**
 * Update state the macOS menu app reports to its server, and the commands the
 * web app can send back through it. The menu app owns Sparkle; the server only
 * relays.
 */

export const MAC_APP_UPDATE_PHASES = [
  "idle",
  "checking",
  "downloading",
  "installing",
  "recovery",
  "error",
] as const;
export type MacAppUpdatePhase = (typeof MAC_APP_UPDATE_PHASES)[number];

export const MAC_APP_UPDATE_ACTIONS = ["check", "install"] as const;
export type MacAppUpdateAction = (typeof MAC_APP_UPDATE_ACTIONS)[number];

export const MAC_APP_UPDATE_STEPS = [
  "download",
  "extract",
  "prepare",
  "stop",
  "backup",
  "verify",
  "replace",
  "start",
  "health",
  "restore-service",
] as const;
export const MAC_APP_UPDATE_RECOVERY_STEP = "rollback" as const;
export type MacAppUpdateProgress = {
  step:
    | (typeof MAC_APP_UPDATE_STEPS)[number]
    | typeof MAC_APP_UPDATE_RECOVERY_STEP;
  percent: number | null;
};
export type MacAppUpdateState = {
  progress?: MacAppUpdateProgress | null;
  /** Installed app version (CFBundleShortVersionString). */
  version: string;
  phase: MacAppUpdatePhase;
  /** Newer version found by the last check, if any. */
  availableVersion: string | null;
  /** ISO timestamp of the last completed check. */
  checkedAt: string | null;
  error: string | null;
  /** Install Updates Automatically, as set in the menu. */
  automatic: boolean;
};

/** `connected` is false when no menu app holds a control connection. */
export type MacAppUpdateSnapshot = {
  connected: boolean;
  state: MacAppUpdateState | null;
  /** Safe display projection of the native journal; never includes its nonce. */
  recovery?: MacAppUpdateRecovery;
};

export type MacAppUpdateRecovery = {
  id: string;
  phase:
    | "staged"
    | "preparing"
    | "backedUp"
    | "activating"
    | "probation"
    | "committed"
    | "restoring"
    | "rolledBack"
    | "aborted"
    | "recoveryRequired";
  error: string | null;
  /** Bundle build identifiers, not display versions. */
  oldBuild: string;
  targetBuild: string;
  /** True only for this journal's acknowledged service restoration. */
  serviceRestored: boolean;
};
