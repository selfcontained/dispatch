import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";

import type { EngineScope } from "@dispatch/runner-protocol/engine-management";
import { LOCAL_ENGINE_SCOPE, engineScopeQuery } from "@/lib/engine-management";

export const engineStatusKey = (scope: EngineScope) =>
  ["engine-status", engineScopeQuery(scope)] as const;

export type EngineUpdateOperation = {
  id: string;
  engineId: string;
  action?: "install" | "update";
  status: "running" | "succeeded" | "failed" | "interrupted";
  phase: "starting" | "refreshing" | "updating" | "complete";
  message: string;
  output: string;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  retryBlocked: boolean;
};

/**
 * An engine Dispatch can drive and whether this machine has its CLI. The
 * ACP adapters ship inside the Dispatch binary, so the CLI is the only
 * thing that can be missing, and it is the person's to install and sign
 * into. Read so a picker can say so before anyone launches an agent.
 */
export type EngineStatus = {
  id: string;
  label: string;
  installed: boolean;
  signedIn?: boolean | null;
  path: string | null;
  /** The CLI's own `--version`, reduced to the number; null when unknown. */
  version?: string | null;
  compatibilityError?: string;
  install: string;
  update?: {
    realPath: string | null;
    source: string;
    packageChannel?: string;
    migrationWarning?: string;
    canUpdate: boolean;
    reason: string;
    command: string;
    latestVersion: string | null;
    latestPending: boolean;
    available: boolean;
    operation?: EngineUpdateOperation | null;
  };
};

export function useEngines(
  enabled = true,
  scope: EngineScope = LOCAL_ENGINE_SCOPE
): {
  engines: EngineStatus[];
  /** Absent while the check is in flight, so nothing reads as missing yet. */
  loaded: boolean;
} {
  const { data } = useQuery<{ engines: EngineStatus[] }>({
    queryKey: engineStatusKey(scope),
    enabled,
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
