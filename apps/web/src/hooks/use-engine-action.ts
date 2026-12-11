import { useQuery, type QueryClient } from "@tanstack/react-query";
import type { EngineActionEvent, EngineActionKind } from "@dispatch/shared";

export const ENGINE_ACTION_QUERY_PREFIX = ["engine-action"] as const;

export function engineActionQueryKey(
  runnerId: string,
  engine: string,
  kind: "engine" | "plugin"
) {
  return ["engine-action", runnerId, engine, kind] as const;
}

export function engineActionBucket(
  action: EngineActionKind
): "engine" | "plugin" {
  return action === "plugin_install" || action === "plugin_update"
    ? "plugin"
    : "engine";
}

export function recordEngineActionEvent(
  queryClient: QueryClient,
  event: EngineActionEvent
): void {
  const bucket = engineActionBucket(event.action);
  queryClient.setQueryData<EngineActionEvent>(
    engineActionQueryKey(event.runnerId, event.engine, bucket),
    event
  );
}

export function clearEngineActionEvents(queryClient: QueryClient): void {
  queryClient.removeQueries({ queryKey: ENGINE_ACTION_QUERY_PREFIX });
}

/** Forgets a finished action once something newer is under way. */
export function clearEngineActionEvent(
  queryClient: QueryClient,
  runnerId: string,
  engine: string,
  kind: "engine" | "plugin"
): void {
  queryClient.setQueryData(engineActionQueryKey(runnerId, engine, kind), null);
}

/**
 * Subscribes to live server-pushed `engine_action.changed` events stored in
 * React Query for one runner + engine + bucket (engine install/update vs plugin).
 */
export function useEngineActionEvent(
  runnerId: string,
  engine: string,
  kind: "engine" | "plugin"
): EngineActionEvent | null {
  const query = useQuery<EngineActionEvent | null>({
    queryKey: engineActionQueryKey(runnerId, engine, kind),
    queryFn: () => null,
    enabled: false,
    staleTime: Infinity,
  });
  return query.data ?? null;
}
