import type {
  RunnerUpdateDetail,
  RunnerUpdateState,
  RunnerUpdateView,
} from "@dispatch/shared";

export type RunnerUpdateStateInput = {
  status: string;
  updateMode: "self" | "with-dispatch";
  updateRequired?: boolean;
  connectionRefusal?: { reason: string; contract: number };
  health?: { working: number };
  update?: RunnerUpdateView;
  pendingAttemptId?: string;
  targetVersion?: string;
  softwareBlocked?: boolean;
};

export type ComputedRunnerUpdateState = {
  updateState: RunnerUpdateState;
  updateDetail?: RunnerUpdateDetail;
};

/**
 * Derive the user-facing admission/update state strictly on the server so the
 * web never inspects contract versions or update eligibility rules.
 */
export function computeRunnerUpdateState(
  input: RunnerUpdateStateInput
): ComputedRunnerUpdateState {
  if (
    input.status === "revoked" ||
    input.status === "pending" ||
    input.updateMode === "with-dispatch"
  )
    return { updateState: "current" };

  if (
    !input.updateRequired &&
    input.connectionRefusal?.reason === "unsupported_contract"
  )
    return {
      updateState: "needs_update",
      updateDetail: { manualAction: "update_runner" },
    };

  const attempt = input.update?.attempt;
  if (
    attempt &&
    attempt.phase !== "cancelling" &&
    (input.updateRequired ||
      attempt.held ||
      attempt.phase === "draining" ||
      attempt.phase === "interrupting")
  ) {
    const workingAgents =
      attempt.phase === "draining"
        ? (attempt.agents ?? input.health?.working ?? 0)
        : 0;
    const targetVersion = attempt.version ?? input.targetVersion;
    const detail: RunnerUpdateDetail = {
      ...(workingAgents > 0 && { workingAgents }),
      ...(targetVersion && { targetVersion }),
    };
    return {
      updateState: "updating",
      ...(Object.keys(detail).length > 0 && { updateDetail: detail }),
    };
  }

  if (!input.updateRequired) return { updateState: "current" };

  if (input.pendingAttemptId) {
    return {
      updateState: "updating",
      ...(input.targetVersion && {
        updateDetail: { targetVersion: input.targetVersion },
      }),
    };
  }

  const result = input.update?.result;
  const available = input.update?.available;

  if (result?.reason === "runner_newer")
    return {
      updateState: "needs_update",
      updateDetail: { manualAction: "update_server" },
    };

  if (result?.reason === "downgrade")
    return {
      updateState: "needs_update",
      updateDetail: { manualAction: "update_runner" },
    };

  if (available?.action === "retry")
    return {
      updateState: "needs_update",
      updateDetail: {
        manualAction: "retry_update",
        ...(available.version && { targetVersion: available.version }),
      },
    };

  if (result?.automaticSkipped)
    return {
      updateState: "needs_update",
      updateDetail: {
        manualAction: available ? "retry_update" : "update_runner",
        ...(available?.version && { targetVersion: available.version }),
      },
    };

  if (input.softwareBlocked || !available)
    return {
      updateState: "needs_update",
      updateDetail: { manualAction: "update_runner" },
    };

  const workingAgents = input.health?.working ?? 0;
  const targetVersion = available.version ?? input.targetVersion;
  const detail: RunnerUpdateDetail = {
    ...(workingAgents > 0 && { workingAgents }),
    ...(targetVersion && { targetVersion }),
  };
  return {
    updateState: "updating",
    ...(Object.keys(detail).length > 0 && { updateDetail: detail }),
  };
}
