import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type {
  EngineActionEvent,
  EngineOperationAck,
  EngineScope,
} from "@dispatch/shared";

import type { ActionFeedbackState } from "@/components/ui/action-feedback";
import { engineStatusKey, type EngineStatus } from "@/hooks/use-engines";
import {
  runnerEnginesKey,
  useRunnerEngineInventory,
} from "@/hooks/use-runner-engines";
import type { Runner } from "@/hooks/use-runners";
import { api } from "@/lib/api";
import { engineScopeQuery } from "@/lib/engine-management";
import { runnerError } from "@/lib/runner-error";
import {
  ENGINE_OPERATION_STEPS,
  engineViews,
  operationKind,
  type EngineView,
} from "./summary";

export function runnerEngineScope(runner: Runner): EngineScope {
  return { runnerId: runner.id };
}

/** Whether Dispatch can ask this runner about its engines right now. */
export function enginesReachable(runner: Runner): boolean {
  return Boolean(runner.engineManagement);
}

/**
 * A runner's engines: what it last reported, from the runner list, updated in
 * place while it can be asked. Updates from server events while work runs.
 */
export function useRunnerEngines(runner: Runner): {
  engines: EngineView[];
  loading: boolean;
  error: Error | null;
  live: boolean;
  refetch: () => void;
} {
  const scope = runnerEngineScope(runner);
  const live = enginesReachable(runner);
  const inventory = useRunnerEngineInventory(scope, live);
  const status = useQuery<{ engines: EngineStatus[] }>({
    queryKey: engineStatusKey(scope),
    enabled: live,
    queryFn: () =>
      api(`/api/v1/engine-management/status?${engineScopeQuery(scope)}`),
    staleTime: 60_000,
  });
  // The runner's last report renders at once; live reads update it in place.
  const entries = live
    ? (inventory.data?.entries ?? runner.engines)
    : runner.engines;
  const statuses =
    (live ? status.data?.engines : undefined) ??
    runner.lastKnown?.engineStatus ??
    [];
  return {
    engines: engineViews(entries, statuses),
    // Rows wait for what they will show, so they don't shift as it arrives.
    loading:
      live &&
      ((inventory.isPending && !runner.engines) ||
        (status.isPending && !runner.lastKnown?.engineStatus)),
    error: live && inventory.isError && !entries ? inventory.error : null,
    live,
    refetch: () => {
      void inventory.refetch();
      void status.refetch();
    },
  };
}

/** Start an install or update; its progress is read from the engine status. */
export function useStartEngineOperation(scope: EngineScope) {
  const queryClient = useQueryClient();
  return useMutation<
    void,
    Error,
    { type: "install" | "update"; engine: string }
  >({
    mutationFn: async (operation) => {
      const { ack } = await api<{ ack: EngineOperationAck }>(
        "/api/v1/engine-management/operations",
        {
          method: "POST",
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({ scope, operation }),
        }
      );
      if (!ack.ok) throw new Error(ack.error);
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: engineStatusKey(scope) }),
        queryClient.invalidateQueries({ queryKey: runnerEnginesKey(scope) }),
      ]),
  });
}

const doing = (kind: "install" | "update") =>
  kind === "install" ? "Installing" : "Updating";

/** "Install failed", plus a reason when there is one worth showing. */
export const engineFailureLabel = (
  kind: "install" | "update",
  reason?: string
) => {
  const failed = `${kind === "install" ? "Install" : "Update"} failed`;
  return reason ? `${failed} · ${reason}` : failed;
};

/**
 * Combines the persisted engine operation record with live `engine_action.changed`
 * SSE events into one authoritative `ActionFeedbackState`, worded for one line.
 */
export function engineOperationFeedback(
  engine: EngineView,
  liveEvent: EngineActionEvent | null
): { server: ActionFeedbackState; serverVersion: string } {
  const operation = engine.status?.update?.operation;
  const liveKind = liveEvent?.action.endsWith("install") ? "install" : "update";
  if (
    liveEvent &&
    (liveEvent.phase === "starting" ||
      liveEvent.phase === "running" ||
      liveEvent.phase === "verifying")
  ) {
    const total = liveEvent.totalSteps ?? 4;
    const step = liveEvent.step ?? 0;
    return {
      server: {
        phase: "progress",
        label: `${doing(liveKind)} · ${step + 1} of ${total}`,
        step,
        totalSteps: total,
      },
      serverVersion: `live:${liveEvent.action}:${liveEvent.phase}:${liveEvent.step ?? ""}:${liveEvent.label}`,
    };
  }
  if (operation?.status === "running") {
    const step = ENGINE_OPERATION_STEPS[operation.phase];
    return {
      server: {
        phase: "progress",
        label: `${doing(operationKind(operation, engine.installed))} · ${step.index + 1} of 4`,
        step: step.index,
        totalSteps: 4,
      },
      serverVersion: `op:${operation.id}:${operation.status}:${operation.phase}:${operation.updatedAt}`,
    };
  }
  if (operation?.status === "failed" || operation?.status === "interrupted") {
    return {
      server: {
        phase: "failed",
        label: engineFailureLabel(
          operationKind(operation, engine.installed),
          runnerError(operation.message, "")
        ),
      },
      serverVersion: `op:${operation.id}:${operation.status}:${operation.finishedAt ?? ""}`,
    };
  }
  if (liveEvent?.phase === "done") {
    return {
      server: { phase: "done", label: liveEvent.label },
      serverVersion: `live:done:${liveEvent.action}:${liveEvent.label}`,
    };
  }
  return {
    server: { phase: "idle" },
    serverVersion: `idle:${engine.installed ? (engine.version ?? "1") : "0"}:${operation?.id ?? ""}:${operation?.status ?? ""}`,
  };
}
