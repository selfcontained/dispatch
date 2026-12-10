import type {
  EngineInventoryEntry,
  EngineSupportedAction,
} from "@dispatch/shared";
import type { RunnerUpdatePhaseView } from "@dispatch/shared";

import type { EngineStatus, EngineUpdateOperation } from "@/hooks/use-engines";
import type { Runner } from "@/hooks/use-runners";
import type { Tone } from "./parts";

/**
 * One engine on one runner: what the runner reported (installed, signed in,
 * the actions it takes) joined with Dispatch's install/update view of it
 * (latest version, the last install or update, the installation).
 */
export type EngineView = {
  id: string;
  label: string;
  installed: boolean;
  version: string | null;
  signedIn: boolean | null;
  /** Who it's signed in as, or how. */
  detail?: string;
  compatibilityError?: string;
  actions: EngineSupportedAction[];
  unsupported?: EngineInventoryEntry["unsupported"];
  /** Absent while the runner can't be asked (offline) or before it answers. */
  status?: EngineStatus;
};

export function engineViews(
  inventory: readonly EngineInventoryEntry[] | null | undefined,
  statuses: readonly EngineStatus[]
): EngineView[] {
  return (inventory ?? []).map((entry) => {
    const status = statuses.find((candidate) => candidate.id === entry.id);
    return {
      id: entry.id,
      label: entry.label,
      installed: entry.installed,
      version: entry.version ?? status?.version ?? null,
      signedIn: entry.signedIn,
      ...(entry.detail !== undefined && { detail: entry.detail }),
      ...((entry.compatibilityError ?? status?.compatibilityError) && {
        compatibilityError:
          entry.compatibilityError ?? status?.compatibilityError,
      }),
      actions: entry.actions,
      ...(entry.unsupported && { unsupported: entry.unsupported }),
      ...(status && { status }),
    };
  });
}

export type EngineRowAction = "sign-in" | "install" | "update" | "retry";

export type EngineSummary = {
  /** The one state worth a line beside the version. */
  text: string;
  tone: Tone;
  busy: boolean;
  /** The one thing to do about it, when the runner takes it. */
  action: EngineRowAction | null;
};

const failed = (operation: EngineUpdateOperation | null | undefined) =>
  operation?.status === "failed" || operation?.status === "interrupted";

/** What the last install/update was; older records predate `action`. */
export function operationKind(
  operation: EngineUpdateOperation,
  installed: boolean
): "install" | "update" {
  return operation.action ?? (installed ? "update" : "install");
}

export function summarizeEngine(engine: EngineView): EngineSummary {
  const operation = engine.status?.update?.operation;
  const can = (action: EngineSupportedAction) =>
    engine.actions.includes(action);
  if (operation?.status === "running")
    return {
      text:
        operationKind(operation, engine.installed) === "install"
          ? "Installing…"
          : "Updating…",
      tone: "info",
      busy: true,
      action: null,
    };
  if (failed(operation)) {
    const kind = operationKind(operation!, engine.installed);
    return {
      text: kind === "install" ? "Install failed" : "Update failed",
      tone: "danger",
      busy: false,
      action: can(kind) && !operation!.retryBlocked ? "retry" : null,
    };
  }
  if (!engine.installed)
    return {
      text: "Not installed",
      tone: "neutral",
      busy: false,
      action: can("install") ? "install" : null,
    };
  const update = engine.status?.update;
  if (engine.compatibilityError)
    return {
      text: "Not compatible with Dispatch",
      tone: "danger",
      busy: false,
      action: update?.available && can("update") ? "update" : null,
    };
  if (engine.signedIn === false && can("login"))
    return {
      text: "Signed out",
      tone: "warning",
      busy: false,
      action: "sign-in",
    };
  if (update?.available && update.latestVersion)
    return {
      text: `${update.latestVersion} available`,
      tone: "info",
      busy: false,
      action: can("update") ? "update" : null,
    };
  return {
    text: engine.signedIn ? (engine.detail ?? "Signed in") : "",
    tone: "neutral",
    busy: false,
    action: null,
  };
}

/** Where an install or update stands, as steps. */
export const ENGINE_OPERATION_STEPS: Record<
  EngineUpdateOperation["phase"],
  { index: number; text: string }
> = {
  starting: { index: 0, text: "Starting" },
  refreshing: { index: 1, text: "Checking the release" },
  updating: { index: 2, text: "Running the installer" },
  complete: { index: 3, text: "Verifying" },
};

/** Where a runner update stands, as steps (see update-coordinator.ts). */
export function runnerUpdateStep(phase: RunnerUpdatePhaseView): number | null {
  switch (phase) {
    case "preparing":
    case "staging":
    case "draining":
    case "interrupting":
      return 0;
    case "settling":
      return 1;
    case "switching":
      return 2;
    case "confirming":
    case "resuming":
      return 3;
    case "cancelling":
      return null;
  }
}
export const RUNNER_UPDATE_STEPS = 4;

export type AttentionItem = {
  key: string;
  text: string;
  tone: Tone;
};

const TONE_ORDER: Record<Tone, number> = {
  danger: 0,
  warning: 1,
  info: 2,
  success: 3,
  neutral: 4,
};

/** Deferrals an operator chose, or that need nothing from anyone. */
const QUIET_DEFERRALS = new Set([
  "drain_cancelled",
  "automatic_drain_cancelled",
  "automatic_disabled",
  "runner_newer",
]);

/**
 * What needs someone's attention on a runner, worst first, from what the
 * runner list reports. Empty unless the runner is online: offline says so
 * itself, and its last-known state may already be stale.
 */
export function runnerAttention(runner: Runner): AttentionItem[] {
  if (runner.status !== "online") return [];
  if (runner.updateState && runner.updateState !== "current") return [];
  const items: AttentionItem[] = [];
  const { attempt, available, result } = runner.update ?? {};
  const failure = runner.health?.maintenanceFailure;
  if (attempt)
    items.push({
      key: "runner-update",
      text: attempt.version ? `Updating to ${attempt.version}` : "Updating",
      tone: "info",
    });
  else if (result?.state === "rolled_back")
    items.push({
      key: "runner-update",
      text: "Runner update rolled back",
      tone: "danger",
    });
  else if (result?.state === "needs_idle")
    items.push({
      key: "runner-update",
      text: "Runner update needs idle agents",
      tone: "warning",
    });
  else if (
    result?.state === "deferred" &&
    !QUIET_DEFERRALS.has(result.reason ?? "")
  )
    items.push({
      key: "runner-update",
      text: "Runner update didn’t finish",
      tone: "warning",
    });
  else if (failure && failure.exitCode !== 75)
    items.push({
      key: "runner-update",
      text: "Runner update failed",
      tone: "danger",
    });
  else if (available)
    items.push({
      key: "runner-update",
      text: "Runner update available",
      tone: "info",
    });
  for (const engine of runner.engines ?? []) {
    if (!engine.installed) continue;
    if (engine.compatibilityError)
      items.push({
        key: `engine-${engine.id}`,
        text: `${engine.label} not compatible`,
        tone: "danger",
      });
    else if (engine.signedIn === false && engine.actions.includes("login"))
      items.push({
        key: `engine-${engine.id}`,
        text: `${engine.label} signed out`,
        tone: "warning",
      });
  }
  return items.sort((a, b) => TONE_ORDER[a.tone] - TONE_ORDER[b.tone]);
}
