import type {
  RunnerUpdatePhaseView,
  RunnerUpdatePreparationReason,
  RunnerUpdateResultReason,
  RunnerUpdateView,
} from "@dispatch/shared";

import {
  RunnerCommand,
  useRunnerInstaller,
} from "@/components/app/runner-onboarding";
import type { Runner } from "@/hooks/use-runners";

/** How runner updates and their outcomes are worded. */
export const PHASES: Record<
  Exclude<RunnerUpdatePhaseView, "draining" | "interrupting" | "resuming">,
  string
> = {
  preparing: "Preparing update…",
  staging: "Downloading and verifying…",
  settling: "Waiting for work to settle…",
  switching: "Switching to the new build…",
  confirming: "Confirming the new build…",
  cancelling: "Cancelling the update…",
};

/** Reasons Dispatch gives, whatever state the runner ended in. */
const STOPPED = {
  dispatch_changed: "Dispatch changed builds during the update.",
  interrupted: "Dispatch lost track of the update, so it cancelled it.",
  no_response: "The runner didn’t report back in time.",
  switch_timeout: "The runner didn’t finish switching in time.",
  state_unsaved: "Dispatch couldn’t save the update’s progress.",
  unsupported: "The runner reconnected without update support.",
  revoked: "The runner’s access was revoked.",
};

const ROLLED_BACK: Record<string, string> = {
  ...STOPPED,
  boot_failed: "The new build didn’t start.",
  confirm_timeout: "The new build wasn’t confirmed in time.",
  reattach_failed: "Running agents didn’t reconnect to the new build.",
  trial_interrupted: "The runner was interrupted while testing the new build.",
  verify_failed: "The new build didn’t match the one Dispatch sent.",
  identity_mismatch: "The new build didn’t match the one Dispatch sent.",
  cancelled: "The runner cancelled the update.",
};

/** Deferrals that `describeResult` words itself. */
type Titled =
  | "drain_cancelled"
  | "automatic_drain_cancelled"
  | "automatic_disabled"
  | "downgrade";

const DEFERRED: Record<string, string> = {
  ...STOPPED,
  drain_timeout: "The wait for agents timed out.",
  force_timeout: "Dispatch couldn’t stop every agent in time.",
  hold_lost: "Dispatch lost its hold on the runner, so it stopped the update.",
  operations_pending: "The runner was still busy, so it didn’t switch.",
  download_failed: "The runner couldn’t download the build.",
  verify_failed: "The runner couldn’t download or verify the build.",
  confirm_timeout: "The update wasn’t confirmed in time.",
  identity_mismatch: "The runner’s build or agents changed during the update.",
  incompatible_handoff: "This build can’t take over running agents.",
  reattach_failed: "Running agents didn’t reconnect in time.",
  boot_failed: "The runner couldn’t restart to switch builds.",
  trial_interrupted: "The runner was interrupted before it could switch.",
  suppressed: "This build failed on this runner before.",
  cancelled: "The runner cancelled the update before switching.",
  staging_timeout: "Downloading and verifying took too long.",
  settle_timeout: "Work on the runner didn’t settle in time.",
  attach_unavailable:
    "Dispatch couldn’t reach every agent running on the runner.",
  runner_newer: "The runner already has this version or newer.",
  // Dispatch couldn't ready the build, so the runner was never asked.
  no_artifact: "Dispatch has no signed build for this runner.",
  downloads_unverifiable:
    "Dispatch can’t verify runner downloads. Update the GitHub CLI on the Dispatch machine.",
  download_unverified: "Dispatch couldn’t fetch and verify the build.",
  preparation_failed: "Dispatch couldn’t prepare the build.",
} satisfies Record<
  Exclude<RunnerUpdateResultReason | RunnerUpdatePreparationReason, Titled>,
  string
>;

export const SKIPPED =
  "Automatic updates will skip this build. Select Update to install it.";

export function describeResult(
  {
    state,
    version,
    reason = "",
    floorVersion,
  }: NonNullable<RunnerUpdateView["result"]>,
  automaticUpdates: boolean | undefined
): {
  title: string;
  detail?: string;
} {
  const update = version ? `Update to ${version}` : "The update";
  switch (state) {
    case "updated":
      return { title: version ? `Updated to ${version}` : "Runner updated" };
    case "needs_idle":
      return {
        title: `${update} needs all agents idle`,
        detail:
          "This build can’t take over running agents. When they’re idle, run this on the runner.",
      };
    case "rolled_back":
      return {
        title: `${update} rolled back`,
        detail:
          ROLLED_BACK[reason] ?? "The runner restored its previous build.",
      };
    case "deferred":
      if (
        reason === "automatic_drain_cancelled" ||
        reason === "drain_cancelled"
      )
        return {
          title: `${update} was cancelled`,
          detail: automaticUpdates ? SKIPPED : undefined,
        };
      if (reason === "automatic_disabled")
        return { title: `${update} was cancelled` };
      if (reason === "downgrade")
        return {
          title: `${update} was refused`,
          detail: floorVersion
            ? `The runner refused it as a downgrade. Its version floor is ${floorVersion}.`
            : "The runner refused it as a downgrade.",
        };
      return {
        title:
          reason === "suppressed"
            ? `${update} is blocked`
            : `${update} didn’t finish`,
        detail: DEFERRED[reason] ?? "The runner stopped the update.",
      };
  }
}

export function UpdateCommand() {
  const { data } = useRunnerInstaller(true);
  return data?.command ? (
    <div className="text-body-sm">
      <RunnerCommand value={data.command} label="Update" />
    </div>
  ) : null;
}

export const maintenanceSteps = {
  prepare: "preparing the update",
  stage: "downloading or verifying the release",
  stop: "stopping the idle service",
  signal: "signaling the runner’s main process",
  replace: "replacing the runner binary",
  start: "starting the updated service",
  restore: "restoring the previous service",
  unit: "refreshing the systemd service",
};

/** Revisions may be reported at different abbreviation lengths. */
export function sameRevision(a: string, b: string) {
  const [short, long] = [a.toLowerCase(), b.toLowerCase()].sort(
    (x, y) => x.length - y.length
  );
  return short!.length >= 7 && long!.startsWith(short!);
}

/** Dispatch is updating this runner, can, or already shows the command. */
export function updatesItself({ update }: Runner) {
  if (!update) return false;
  const { attempt, available, result } = update;
  if (attempt || result?.state === "needs_idle") return true;
  // Trying again cannot get past the runner's version floor; the command can.
  return Boolean(available) && result?.reason !== "downgrade";
}
