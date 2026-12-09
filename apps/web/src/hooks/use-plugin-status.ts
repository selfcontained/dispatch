import type { RunnerPluginStatus as PluginStatus } from "../../../server/src/routes/plugin";
import { useDefaultEngineScope } from "./use-default-engine-scope";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import type { PluginEngine as PluginAgentType } from "@dispatch/shared";
import type { EngineScope } from "@dispatch/shared";

import { engineScopeQuery } from "@/lib/engine-management";
import { runnerEngineCapability } from "@/lib/engine-management";
import { toast } from "@/components/ui/toast";

export type { PluginAgentType, PluginStatus };

export const AGENT_TYPE_LABELS: Record<PluginAgentType, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

/** Engines with a Dispatch plugin; the labels above must name every one. */
export function hasPlugin(engine: string): engine is PluginAgentType {
  return Object.hasOwn(AGENT_TYPE_LABELS, engine);
}

export const pluginStatusKey = (scope: EngineScope) =>
  ["plugin", "status", engineScopeQuery(scope)] as const;
export const PLUGIN_STATUS_QUERY_KEY = ["plugin", "status"] as const;

type PluginStatusResponse = { statuses: PluginStatus[] };

export function usePluginStatus(requestedScope?: EngineScope, enabled = true) {
  const scope = useDefaultEngineScope(requestedScope);
  return useQuery<PluginStatusResponse>({
    queryKey: pluginStatusKey(scope),
    enabled: enabled && !!scope.runnerId,
    queryFn: () =>
      api<PluginStatusResponse>(
        `/api/v1/engine-management/plugins?${engineScopeQuery(scope)}`
      ),
    // The server caches its own check for up to an hour (each check does a
    // git fetch); no need to poll faster than that from here.
    staleTime: 5 * 60 * 1000,
  });
}

type UpdatePluginResponse = { status: PluginStatus };

export function useUpdatePlugin(
  action: "update" | "install" = "update",
  requestedScope?: EngineScope
) {
  const scope = useDefaultEngineScope(requestedScope);
  const queryClient = useQueryClient();
  return useMutation<UpdatePluginResponse, Error, PluginAgentType>({
    mutationFn: async (agentType) => {
      const { status } = await runnerEngineCapability(
        scope,
        {
          type: action === "install" ? "plugin_install" : "plugin_update",
          engine: agentType,
          plugin: "dispatch@dispatch",
        },
        "plugin_status"
      );
      return { status: { ...status, agentType } };
    },
    onSuccess: (data) => {
      queryClient.setQueryData<PluginStatusResponse>(
        pluginStatusKey(scope),
        (prev) => {
          const statuses = prev?.statuses ?? [];
          const next = statuses.filter(
            (s) => s.agentType !== data.status.agentType
          );
          next.push(data.status);
          return { statuses: next };
        }
      );
      const label = AGENT_TYPE_LABELS[data.status.agentType];
      // A 200 with the commands run successfully doesn't guarantee
      // updateAvailable flipped to false — the re-check could still see a
      // stale snapshot, or upstream could have published again in the
      // interim. Without this, that case renders as the row silently
      // resetting to exactly its pre-click state, indistinguishable from
      // the click doing nothing at all.
      if (data.status.detectionError || !data.status.installed) {
        toast.warning(`Couldn’t confirm the ${label} plugin.`, {
          description: "The command finished. Retry the status check.",
        });
      } else if (data.status.updateAvailable) {
        toast.warning(`${label} is still on v${data.status.currentVersion}.`, {
          description: "The update ran. Check again, or run it manually.",
        });
      } else {
        toast.success(
          `Dispatch plugin ${action === "install" ? "installed" : "updated"} for ${label}.`,
          { description: "Start a fresh agent session to load it." }
        );
      }
    },
    onError: () => {
      // A failed update can still have refreshed the marketplace snapshot
      // server-side (the error surfaces the mutating step, not the
      // refresh). Refetch rather than trust stale client state.
      void queryClient.invalidateQueries({ queryKey: pluginStatusKey(scope) });
    },
  });
}

export function useRefreshPluginStatus(requestedScope?: EngineScope) {
  const scope = useDefaultEngineScope(requestedScope);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api<PluginStatusResponse>(
        `/api/v1/engine-management/plugins?${engineScopeQuery(scope)}&refresh=true`
      ),
    onSuccess: (data) => queryClient.setQueryData(pluginStatusKey(scope), data),
  });
}
