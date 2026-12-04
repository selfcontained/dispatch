import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { EngineOperationAck, EngineScope } from "@dispatch/shared";

import { engineStatusKey, type EngineStatus } from "@/hooks/use-engines";
import {
  runnerEnginesKey,
  useRunnerEngineInventory,
} from "@/hooks/use-runner-engines";
import type { Runner } from "@/hooks/use-runners";
import { api } from "@/lib/api";
import { engineScopeQuery } from "@/lib/engine-management";
import { engineViews, type EngineView } from "./summary";

export function runnerEngineScope(runner: Runner): EngineScope {
  return { runnerId: runner.id };
}

/** Whether Dispatch can ask this runner about its engines right now. */
export function enginesReachable(runner: Runner): boolean {
  return Boolean(runner.engineManagement);
}

/**
 * A runner's engines: what it last reported, from the runner list, updated in
 * place while it can be asked. Polls while an install or update runs so its
 * steps show.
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
    // Fast while an install or update runs; slower while a blocked retry or
    // a latest-version lookup may clear on its own.
    refetchInterval: (query) => {
      const engines = query.state.data?.engines ?? [];
      if (
        engines.some((engine) => engine.update?.operation?.status === "running")
      )
        return 1_500;
      return engines.some(
        (engine) =>
          engine.update?.operation?.retryBlocked || engine.update?.latestPending
      )
        ? 5_000
        : false;
    },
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
