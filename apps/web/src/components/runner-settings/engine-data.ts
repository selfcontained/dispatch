import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type {
  EngineOperationAck,
  EngineScope,
} from "@dispatch/runner-protocol/engine-management";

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
  return runner.engineScope ?? { kind: "runner", runnerId: runner.id };
}

/** Whether Dispatch can ask this runner about its engines right now. */
export function enginesReachable(runner: Runner): boolean {
  return Boolean(runner.engineManagement);
}

/**
 * A runner's engines: live while it can be asked, otherwise what it last
 * reported. Polls while an install or update runs so its steps show.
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
    refetchInterval: (query) =>
      query.state.data?.engines.some(
        (engine) => engine.update?.operation?.status === "running"
      )
        ? 1_500
        : false,
  });
  const entries = live
    ? (inventory.data?.entries ?? runner.engines)
    : runner.engines;
  return {
    engines: engineViews(entries, live ? (status.data?.engines ?? []) : []),
    loading: live && inventory.isPending && !runner.engines,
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
