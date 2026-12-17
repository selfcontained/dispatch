import type {
  MacAppUpdateRecovery,
  MacAppUpdateSnapshot,
} from "@dispatch/shared";
import type {
  UpdateProgressPhase,
  UpdateProgressView,
} from "@/components/app/update-progress-card";

export type MacUpdateAttempt = {
  target: string | null;
  from: string;
  installing: boolean;
  startedAt?: number;
  offlineAt?: number;
  finishedAt?: number;
  transactionId?: string;
  previousId?: string;
  retrying?: boolean;
  started?: boolean;
  failed?: boolean;
  done?: boolean;
};
export function isTerminalRecovery(r: MacAppUpdateRecovery): boolean {
  return ["committed", "rolledBack", "aborted", "recoveryRequired"].includes(
    r.phase
  );
}
export function matchingRecovery(
  snapshot: MacAppUpdateSnapshot | undefined,
  attempt: MacUpdateAttempt | null
) {
  const r = snapshot?.recovery;
  if (!r || !attempt) return r;
  if (attempt.transactionId)
    return r.id === attempt.transactionId ? r : undefined;
  return r.id !== attempt.previousId ? r : undefined;
}
export function recoveryResultKey(r: MacAppUpdateRecovery): string {
  return `${r.id}:${r.phase}:${r.serviceRestored ? "handled" : "pending"}`;
}
export function hasUpdateEvidence(
  snapshot: MacAppUpdateSnapshot | undefined,
  attempt: MacUpdateAttempt | null
): boolean {
  const state = snapshot?.state,
    r = matchingRecovery(snapshot, attempt);
  if (state?.phase === "downloading") return true;
  return (
    state?.phase === "installing" &&
    Boolean(
      attempt ||
      state.progress ||
      (r && !r.serviceRestored && r.phase !== "staged")
    ) &&
    !(r && isTerminalRecovery(r) && r.serviceRestored)
  );
}
export function advanceMacUpdateAttempt(
  snapshot: MacAppUpdateSnapshot | undefined,
  attempt: MacUpdateAttempt | null,
  connection: string,
  now: number
): MacUpdateAttempt | null {
  const r = matchingRecovery(snapshot, attempt),
    active = hasUpdateEvidence(snapshot, attempt);
  if (
    !attempt ||
    (snapshot?.state?.phase === "downloading" && r && isTerminalRecovery(r))
  ) {
    if (!active) return null;
    const previous = snapshot?.recovery;
    return {
      target: snapshot?.state?.availableVersion ?? null,
      from: snapshot?.state?.version ?? "Dispatch",
      installing: snapshot?.state?.phase === "installing",
      startedAt: now,
      ...(previous && isTerminalRecovery(previous)
        ? { previousId: previous.id }
        : { transactionId: previous?.id }),
    };
  }
  const finished =
    Boolean(
      r &&
      isTerminalRecovery(r) &&
      (r.serviceRestored || r.phase === "recoveryRequired")
    ) || Boolean(snapshot?.state?.error && !attempt.retrying);
  const next = {
    ...attempt,
    target: attempt.target ?? snapshot?.state?.availableVersion ?? null,
    offlineAt:
      connection === "disconnected" && !finished
        ? (attempt.offlineAt ?? now)
        : connection === "connected"
          ? undefined
          : attempt.offlineAt,
    transactionId: attempt.transactionId ?? r?.id,
    finishedAt: finished ? (attempt.finishedAt ?? now) : undefined,
    installing:
      attempt.installing || (active && snapshot?.state?.phase === "installing"),
    started: attempt.started || active,
    retrying: attempt.retrying && Boolean(snapshot?.state?.error),
  };
  return JSON.stringify(next) === JSON.stringify(attempt) ? attempt : next;
}
export function updateClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
/** Pure derivation. Only the caller's injected clock advances elapsed labels. */
export function deriveMacUpdateProgress({
  snapshot,
  attempt,
  disconnected,
  now,
  serverVersion,
  dismissedId,
  requestLive = false,
  versionRefreshing = false,
  versionError = false,
}: {
  snapshot: MacAppUpdateSnapshot | undefined;
  attempt: MacUpdateAttempt | null;
  disconnected: boolean;
  now: number;
  serverVersion?: string | null;
  dismissedId?: string | null;
  requestLive?: boolean;
  versionRefreshing?: boolean;
  versionError?: boolean;
}): (UpdateProgressView & { resultId: string | null }) | null {
  const state = snapshot?.state;
  let r = matchingRecovery(snapshot, attempt);
  const active = hasUpdateEvidence(snapshot, attempt);
  // A new download can precede creation of its journal. Ignore the previous outcome.
  if (
    state?.phase === "downloading" &&
    r &&
    isTerminalRecovery(r) &&
    !attempt?.transactionId
  )
    r = undefined;
  if (
    r &&
    isTerminalRecovery(r) &&
    dismissedId === recoveryResultKey(r) &&
    !attempt &&
    !active
  )
    return null;
  const relevant = Boolean(attempt || active || (r && r.phase !== "staged"));
  if (!relevant) return null;
  const from = attempt?.from ?? state?.version ?? serverVersion ?? "Dispatch";
  const current = serverVersion ?? state?.version ?? from;
  const target = attempt?.target ?? state?.availableVersion ?? "Update";
  const elapsed = attempt?.startedAt
    ? updateClock((attempt.finishedAt ?? now) - attempt.startedAt)
    : "";
  const resultId =
    (r ? recoveryResultKey(r) : null) ??
    (attempt ? `attempt:${attempt.startedAt ?? attempt.target}` : null);
  const base: UpdateProgressView & { resultId: string | null } = {
    phase: "prepare",
    title: "Updating Dispatch",
    from,
    target,
    status: "Preparing server",
    detail: "",
    elapsed,
    tint: "info",
    results: [],
    resultId,
  };
  if (!snapshot && attempt)
    return {
      ...base,
      phase: "reconnected",
      status: "Reading update result",
      detail: "Reconnecting",
    };
  const finish = (
    phase: UpdateProgressPhase,
    title: string,
    status: string,
    detail: string,
    results: UpdateProgressView["results"]
  ): typeof base => ({
    ...base,
    target: phase === "success" ? current : base.target,
    phase,
    title,
    status,
    detail,
    results,
    tint:
      phase === "success"
        ? "success"
        : phase === "rollback"
          ? "warning"
          : "neutral",
    badge: {
      tone:
        phase === "success"
          ? "success"
          : phase === "rollback"
            ? "warning"
            : phase === "failed"
              ? "danger"
              : "neutral",
      text:
        phase === "success"
          ? "Updated"
          : phase === "rollback"
            ? "Rolled back"
            : phase === "failed"
              ? "Failed"
              : "No result",
    },
  });
  const settled =
    Boolean(
      r &&
      isTerminalRecovery(r) &&
      (r.serviceRestored || r.phase === "recoveryRequired")
    ) || Boolean(attempt?.finishedAt);
  if (
    disconnected &&
    !settled &&
    (active || attempt || (r && !r.serviceRestored))
  ) {
    const lastStep = state?.progress?.step;
    const knownPrefix = lastStep
      ? ({ download: 0, extract: 1, prepare: 2, stop: 3 }[
          lastStep as "download" | "extract" | "prepare" | "stop"
        ] ?? 4)
      : attempt?.installing
        ? 2
        : 0;
    const offline = attempt?.offlineAt ? now - attempt.offlineAt : 0;
    return {
      ...base,
      phase: "down",
      completedSteps: knownPrefix,
      status:
        offline >= 120000 ? "Still reconnecting" : "Restarting · reconnecting",
      detail: `Offline ${updateClock(offline)}${offline >= 120000 ? " · retrying" : ""}`,
    };
  }
  if (r) {
    if (r.phase === "recoveryRequired")
      return finish(
        "failed",
        "Update needs attention",
        "Recovery needs attention",
        "Choose Retry Update Recovery on the Mac",
        [["fail", r.error ?? "Service restoration could not finish"]]
      );
    if (
      !r.serviceRestored &&
      !attempt?.retrying &&
      (state?.phase === "recovery" || state?.phase === "error" || state?.error)
    )
      return finish(
        "failed",
        "Update needs attention",
        "Recovery needs attention",
        "Choose Retry Update Recovery on the Mac",
        [
          ["fail", state.error ?? "Service restoration failed"],
          ["info", "Restoration unconfirmed"],
        ]
      );
    if (["committed", "rolledBack", "aborted"].includes(r.phase)) {
      if (!r.serviceRestored)
        return {
          ...base,
          phase: "reconnected",
          status: "Restoring service",
          detail: "Waiting for restoration confirmation",
        };
      if (versionError)
        return finish(
          "unknown",
          "Update result unconfirmed",
          "Version not confirmed",
          "Couldn’t refresh the running version",
          [
            ["info", "Service restoration confirmed"],
            ["info", "Running version unconfirmed"],
          ]
        );
      if (r.phase === "committed" && versionRefreshing)
        return {
          ...base,
          phase: "reconnected",
          status: "Reading update result",
          detail: "Refreshing the running version",
        };
      if (
        r.phase === "committed" &&
        attempt?.target &&
        current !== attempt.target
      )
        return finish(
          "unknown",
          `Running ${current}`,
          "Result not reported",
          "Reported target could not be confirmed",
          [["info", "Restoration record does not match the reported version"]]
        );
      if (r.phase === "committed")
        return finish(
          "success",
          `Updated to ${current}`,
          `Server running ${current}`,
          elapsed ? `Took ${elapsed}` : "Service restored",
          [
            ["ok", "Backup verified"],
            ["ok", "App replaced"],
            ["ok", "Health check passed"],
            ["ok", "Service restored"],
          ]
        );
      if (r.phase === "rolledBack")
        return finish(
          "rollback",
          `Still on ${current}`,
          "Update rolled back",
          `${current} restored`,
          [
            ["ok", "Backup verified"],
            ["fail", r.error ?? "The update could not finish"],
            ["undo", "Previous app and state restored"],
            ["ok", "Service restored"],
          ]
        );
      return finish(
        "failed",
        "Update didn’t finish",
        "Update stopped",
        `Running ${current}`,
        [
          ["fail", r.error ?? "The update was aborted"],
          ["ok", "Service restored"],
        ]
      );
    }
    if (r.phase === "restoring")
      return {
        ...base,
        phase: "reconnected",
        status: "Restoring Dispatch",
        detail: "Restoring the previous app and state",
      };
  }
  if (r && !active && !isTerminalRecovery(r) && r.phase !== "staged") {
    return {
      ...base,
      phase: r.phase === "preparing" ? "prepare" : "reconnected",
      status:
        r.phase === "preparing" ? "Preparing server" : "Checking readiness",
      detail: "Update in progress",
    };
  }
  if (state?.error && !attempt?.retrying)
    return {
      ...finish(
        "failed",
        "Update didn’t finish",
        "Update failed",
        `Running ${current}`,
        [["fail", state.error]]
      ),
      ...(state.progress?.step === "download"
        ? { failedSegment: "download" as const }
        : {}),
    };
  if (active && state) {
    const step =
      state.progress?.step ??
      (state.phase === "downloading" ? "download" : "prepare");
    const phases: Record<string, UpdateProgressPhase> = {
      download: "download",
      extract: "extract",
      prepare: "prepare",
      stop: "stop",
    };
    const labels: Record<string, string> = {
      download: "Downloading",
      extract: "Extracting",
      prepare: "Preparing server",
      stop: "Stopping server",
      backup: "Backing up state",
      verify: "Verifying backup",
      replace: "Replacing app",
      start: "Starting server",
      health: "Checking readiness",
      "restore-service": "Restoring service",
      rollback: "Restoring Dispatch",
    };
    return {
      ...base,
      phase: phases[step] ?? "reconnected",
      status: labels[step] ?? "Installing",
      detail: step === "download" ? `Dispatch ${target}` : "",
      ...(step === "download" && state.progress?.percent != null
        ? { percent: state.progress.percent }
        : {}),
    };
  }
  if (attempt && state?.phase === "checking")
    return {
      ...base,
      phase: "check",
      status: "Starting update",
      detail: `Dispatch ${target}`,
    };
  if (
    requestLive &&
    (attempt?.retrying || (attempt && !attempt.started && !attempt.installing))
  )
    return {
      ...base,
      phase: "check",
      status: "Starting update",
      detail: `Dispatch ${target}`,
    };
  return finish(
    "unknown",
    `Running ${current}`,
    "Result not reported",
    "Restoration unconfirmed",
    [["info", "No matching completed update record"]]
  );
}
