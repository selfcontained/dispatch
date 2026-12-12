import { useDefaultEngineScope } from "./use-default-engine-scope";
import type {
  AgentConfigResponse,
  AgentConfigUpdateRequest,
  AgentUsageResponse,
  CodexAutoResetSettings,
  ProviderPlansResponse,
} from "@dispatch/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { atomFamily } from "jotai/utils";
import { useAtom } from "jotai";
import { useEffect, useMemo } from "react";

import type { EngineScope } from "@dispatch/shared";
import { engineScopeQuery } from "@/lib/engine-management";
import { runnerEngineCapability } from "@/lib/engine-management";
import { createClientId } from "@/lib/client-id";
import { api } from "@/lib/api";
import { atomWithLocalStorage } from "@/lib/store";

const configKey = (agentId: string | null) => ["agent-config", agentId];
const usageKey = (agentId: string | null) => ["agent-usage", agentId];
export const providerPlansKey = (scope: EngineScope) =>
  ["usage-plans", engineScopeQuery(scope)] as const;
export const codexAutoResetKey = (scope: EngineScope) =>
  ["codex-auto-reset", scope.runnerId] as const;
type PlansReport = ProviderPlansResponse & { codexResetAccount?: string };
async function readProviderPlans(
  scope: EngineScope,
  force = false
): Promise<PlansReport> {
  return (
    await runnerEngineCapability(
      scope,
      { type: "provider_usage", ...(force && { force: true }) },
      "provider_usage"
    )
  ).usage;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * The last plans answer, kept across reloads so the usage popover opens on
 * it (with its age) instead of on placeholders that grow into the real rows.
 */
const lastPlansAtom = atomFamily((runnerId: string) =>
  atomWithLocalStorage<ProviderPlansResponse | null>(
    `dispatch:usage-plans:${runnerId}`,
    null,
    {
      validate: (value): value is ProviderPlansResponse | null =>
        value === null ||
        (isObject(value) &&
          typeof value.checkedAt === "string" &&
          Array.isArray(value.providers)),
    }
  )
);

/**
 * The live session's settings (model, effort). An engine can change them on
 * its own (a /model typed at it), so an open pane keeps checking.
 */
export function useAgentConfig(agentId: string | null, active: boolean) {
  return useQuery<AgentConfigResponse>({
    queryKey: configKey(agentId),
    queryFn: () =>
      api(`/api/v1/agents/${encodeURIComponent(agentId ?? "")}/config`),
    enabled: !!agentId && active,
    refetchInterval: active ? 15_000 : false,
    staleTime: 5_000,
  });
}

/** Set one of the live session's options; the answer is the engine's options after it. */
export function useSetAgentConfig(agentId: string | null) {
  const queryClient = useQueryClient();
  return useMutation<AgentConfigResponse, Error, AgentConfigUpdateRequest>({
    mutationFn: (body) =>
      api(`/api/v1/agents/${encodeURIComponent(agentId ?? "")}/config`, {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(configKey(agentId), data);
    },
  });
}

/**
 * What the agent has used. Read once an agent is open and again when the
 * caller asks (`refresh`, on a turn starting or settling); never polled —
 * while a turn runs, its stream entry carries the context as it fills.
 */
export function useAgentUsage(agentId: string | null, active: boolean) {
  const queryClient = useQueryClient();
  const query = useQuery<AgentUsageResponse>({
    queryKey: usageKey(agentId),
    queryFn: () =>
      api(`/api/v1/agents/${encodeURIComponent(agentId ?? "")}/usage`),
    enabled: !!agentId && active,
    staleTime: 5_000,
  });
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: usageKey(agentId) });
  return { ...query, refresh };
}

/** What Codex answered to spending one of the account's limit resets. */
export type CodexResetResult = {
  /** `ok` when windows were reset; `nothing_to_reset` or `no_credit` otherwise. */
  code: string;
  windowsReset: number;
};

/**
 * Spend one of the Codex account's limit resets. Only ever sent from the
 * confirmed dialog; the plans are read again once it answers.
 */
export function useConsumeCodexReset(requestedScope?: EngineScope) {
  const scope = useDefaultEngineScope(requestedScope);
  const queryClient = useQueryClient();
  return useMutation<CodexResetResult, Error, void>({
    mutationFn: async () => {
      const report = queryClient.getQueryData<PlansReport>(
        providerPlansKey(scope)
      );
      const account =
        report?.codexResetAccount ??
        (await readProviderPlans(scope)).codexResetAccount;
      if (!account)
        throw new Error(
          "Codex did not confirm the reset. Check usage before trying again."
        );
      return runnerEngineCapability(
        scope,
        { type: "codex_reset", account, requestId: createClientId() },
        "codex_reset"
      );
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: providerPlansKey(scope) }),
  });
}

/** Per-runner setting for automatically applying expiring Codex reset credits. */
export function useCodexAutoReset(
  requestedScope?: EngineScope,
  enabled = true
) {
  const scope = useDefaultEngineScope(requestedScope);
  return useQuery<CodexAutoResetSettings>({
    queryKey: codexAutoResetKey(scope),
    queryFn: () =>
      api(
        `/api/v1/runners/${encodeURIComponent(scope.runnerId)}/usage/codex/auto-reset`
      ),
    enabled: enabled && !!scope.runnerId,
    staleTime: 30_000,
  });
}

export function useSetCodexAutoReset(requestedScope?: EngineScope) {
  const scope = useDefaultEngineScope(requestedScope);
  const queryClient = useQueryClient();
  return useMutation<CodexAutoResetSettings, Error, boolean>({
    mutationFn: (enabled) =>
      api(
        `/api/v1/runners/${encodeURIComponent(scope.runnerId)}/usage/codex/auto-reset`,
        {
          method: "PUT",
          body: JSON.stringify({ enabled }),
        }
      ),
    onSuccess: (data) => {
      queryClient.setQueryData(codexAutoResetKey(scope), data);
    },
  });
}

/** A transient probe cannot replace the runner's last reported limits. */
export function retainPlanSnapshot(
  previous: ProviderPlansResponse | undefined,
  next: ProviderPlansResponse
): ProviderPlansResponse {
  return {
    ...next,
    providers: next.providers.map((plan) => {
      const stored = previous?.providers.find(
        (candidate) => candidate.engine === plan.engine
      );
      return plan.checking && stored?.observedAt && stored.windows.length
        ? stored
        : plan;
    }),
  };
}

/** How much of the subscription plans the engines' logins have used. */
export function useProviderPlans(
  enabled: boolean,
  requestedScope?: EngineScope
) {
  const scope = useDefaultEngineScope(requestedScope);
  const queryClient = useQueryClient();
  const [stored, setLast] = useAtom(lastPlansAtom(scope.runnerId));
  const last = stored;
  const query = useQuery<ProviderPlansResponse>({
    queryKey: providerPlansKey(scope),
    queryFn: async () =>
      retainPlanSnapshot(
        queryClient.getQueryData<ProviderPlansResponse>(
          providerPlansKey(scope)
        ) ??
          last ??
          undefined,
        await readProviderPlans(scope)
      ),
    enabled: enabled && !!scope.runnerId,
    staleTime: 60_000,
    // Read when enabled; the usage chip enables this while mounted, without
    // polling, so its closed-state reminder can use fresh data. Keep the last answer, from
    // this page or a previous one, so an open shows it at once and refreshes
    // behind it. Initial data (not a placeholder) keeps it on screen when the
    // refresh fails, and its own date decides whether it is stale.
    gcTime: Infinity,
    initialData: last ?? undefined,
    initialDataUpdatedAt: last ? Date.parse(last.checkedAt) || 0 : undefined,
  });
  useEffect(() => {
    if (query.data)
      setLast((previous) =>
        retainPlanSnapshot(previous ?? undefined, query.data!)
      );
  }, [query.data, setLast]);
  const refresh = useMutation<ProviderPlansResponse, Error, void>({
    mutationFn: async () =>
      retainPlanSnapshot(
        queryClient.getQueryData<ProviderPlansResponse>(
          providerPlansKey(scope)
        ) ??
          last ??
          undefined,
        await readProviderPlans(scope, true)
      ),
    onSuccess: (data) =>
      queryClient.setQueryData(providerPlansKey(scope), data),
  });
  const data = useMemo(
    () =>
      query.data
        ? retainPlanSnapshot(last ?? undefined, query.data)
        : (last ?? undefined),
    [query.data, last]
  );
  return { ...query, data, refresh };
}
