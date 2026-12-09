import type { RunnerUpdateDetail, RunnerUpdateState } from "@dispatch/shared";

export type RunnerUpdatePresentation = {
  state: Exclude<RunnerUpdateState, "current">;
  badge: "Updating" | "Needs update";
  tone: "info" | "warning";
  line: string;
};

/**
 * Turn server-computed updateState/updateDetail into the badge and one short
 * line shown in Settings → Runners and the Launch dialog. Contains no version
 * or contract logic.
 */
export function runnerUpdatePresentation(runner: {
  name?: string;
  updateState?: RunnerUpdateState;
  updateDetail?: RunnerUpdateDetail;
}): RunnerUpdatePresentation | null {
  if (runner.updateState === "updating") {
    const working = runner.updateDetail?.workingAgents;
    const version = runner.updateDetail?.targetVersion;
    const line =
      working && working > 0
        ? `Finishing ${working} ${working === 1 ? "agent" : "agents"}, then updating`
        : version
          ? `Updating to ${version}`
          : "Updating runner";
    return {
      state: "updating",
      badge: "Updating",
      tone: "info",
      line,
    };
  }
  if (runner.updateState === "needs_update") {
    const action = runner.updateDetail?.manualAction;
    const targetName = runner.name?.trim() || "the runner";
    const line =
      action === "update_server"
        ? "Update Dispatch to match this runner"
        : action === "retry_update"
          ? "Retry update or run the update command"
          : `Run the update command on ${targetName}`;
    return {
      state: "needs_update",
      badge: "Needs update",
      tone: "warning",
      line,
    };
  }
  return null;
}
