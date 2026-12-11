import { useDefaultEngineScope } from "./use-default-engine-scope";
import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";

import type { EngineScope } from "@dispatch/shared";
import { engineScopeQuery } from "@/lib/engine-management";

export const engineStatusKey = (scope: EngineScope) =>
  ["engine-status", engineScopeQuery(scope)] as const;

export type { EngineUpdateOperation, EngineStatus } from "@dispatch/shared";
import type { EngineStatus } from "@dispatch/shared";

export function useEngines(
  enabled = true,
  requestedScope?: EngineScope
): {
  engines: EngineStatus[];
  /** Absent while the check is in flight, so nothing reads as missing yet. */
  loaded: boolean;
} {
  const scope = useDefaultEngineScope(requestedScope);
  const { data } = useQuery<{ engines: EngineStatus[] }>({
    queryKey: engineStatusKey(scope),
    enabled: enabled && !!scope.runnerId,
    queryFn: () =>
      api(`/api/v1/engine-management/status?${engineScopeQuery(scope)}`),
    staleTime: 60_000,
  });
  return { engines: data?.engines ?? [], loaded: data !== undefined };
}

/** What to say under a picker when the chosen engine is not installed. */
export function missingEngine(
  engines: readonly EngineStatus[],
  agentType: string
): EngineStatus | null {
  const engine = engines.find((candidate) => candidate.id === agentType);
  return engine && !engine.installed ? engine : null;
}

/**
 * The CLI Dispatch will drive for this engine, as one quiet line
 * ("Codex 0.155.1 · /opt/homebrew/bin/codex"): which binary and which
 * release decide the models on offer, so a picker names them. Null when
 * the engine is not installed or unknown.
 */
export function engineSummary(
  engines: readonly EngineStatus[],
  agentType: string
): string | null {
  const engine = engines.find((candidate) => candidate.id === agentType);
  if (!engine?.installed || !engine.path) return null;
  const name = engine.version
    ? `${engine.label} ${engine.version}`
    : engine.label;
  return `${name} · ${engine.path}`;
}
