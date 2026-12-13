import { useSetAtom } from "jotai";
import { lastAgentIdAtomFamily } from "@/lib/store";
import { useProjectNavigate, useProjectScope } from "@/hooks/use-projects";
import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { type Agent } from "@/components/app/types";
import { type AgentType } from "@/lib/agent-types";
import { AGENT_LEFT_STATE, agentRoute } from "@/lib/agent-routes";
import { agentProjectQuery } from "@/lib/project-scope";
import { api } from "@/lib/api";
import { announceArchiveResult } from "@/lib/archive-feedback";
import { toast } from "@/components/ui/toast";
import { sortAgentsByCreatedAtDesc } from "@/lib/agent-sort";

type UseAgentActionsParams = {
  routeAgentId: string | undefined;
  setExpandedAgentId: React.Dispatch<React.SetStateAction<string | null>>;
  setCreateOpen: (open: boolean) => void;
  setRequestedCreateType: (type: AgentType | null) => void;
  setLastUsedAgentType: (type: AgentType) => void;
  refreshFiles: (agentId: string) => void;
};

export function useAgentActions({
  routeAgentId,
  setExpandedAgentId,
  setCreateOpen,
  setRequestedCreateType,
  setLastUsedAgentType,
  refreshFiles,
}: UseAgentActionsParams) {
  const navigate = useProjectNavigate();
  const { selectionScopeKey, scopeKey } = useProjectScope();
  const remember = useSetAtom(lastAgentIdAtomFamily(selectionScopeKey));
  const queryClient = useQueryClient();

  const ensureAuxExpanded = useCallback(
    (agentId: string) => {
      setExpandedAgentId(agentId);
    },
    [setExpandedAgentId]
  );

  const openAgent = useCallback(
    async (agent: Agent) => {
      navigate(agentRoute(agent.id));
      ensureAuxExpanded(agent.parentAgentId ?? agent.id);
      refreshFiles(agent.id);
    },
    [ensureAuxExpanded, navigate, refreshFiles]
  );

  const startAgent = useCallback(
    async (agent: Agent) => {
      navigate(agentRoute(agent.id));
      ensureAuxExpanded(agent.parentAgentId ?? agent.id);
      try {
        await api(`/api/v1/agents/${agent.id}/start`, {
          method: "POST",
          body: JSON.stringify({}),
        });
      } catch (error) {
        toast.error(`Couldn’t resume “${agent.name}”.`, { error });
        return;
      }
      refreshFiles(agent.id);
    },
    [ensureAuxExpanded, navigate, refreshFiles]
  );

  const closeAgentAndClearSelection = useCallback(() => {
    remember(null);
    navigate("/agents");
  }, [navigate, remember]);

  // A stopped agent's Chat stays readable, so stopping never leaves the
  // route.
  const stopAgent = useCallback(async (agent: Agent) => {
    await api(`/api/v1/agents/${agent.id}/stop`, {
      method: "POST",
      body: JSON.stringify({ force: false }),
    });
  }, []);

  const deleteAgent = useCallback(
    async (agent: Agent, cleanupWorktree?: string) => {
      const searchParams = new URLSearchParams();
      if (cleanupWorktree) {
        searchParams.set("cleanupWorktree", cleanupWorktree);
      }
      const qs = searchParams.toString();
      await api(`/api/v1/agents/${agent.id}${qs ? `?${qs}` : ""}`, {
        method: "DELETE",
      });
      announceArchiveResult(queryClient, agent);
      // Only once accepted: a failed archive leaves the agent where it was.
      setExpandedAgentId((current) => (current === agent.id ? null : current));
      if (routeAgentId === agent.id) {
        navigate("/agents", {
          replace: true,
          state: { [AGENT_LEFT_STATE]: true },
        });
      }
    },
    [navigate, queryClient, routeAgentId, setExpandedAgentId]
  );

  const handleAgentCreated = useCallback(
    async (agent: Agent, agentType: AgentType) => {
      setCreateOpen(false);
      setRequestedCreateType(null);
      setLastUsedAgentType(agentType);
      queryClient.setQueryData<Agent[]>(["agents"], (old) => {
        if (!old) return [agent];
        const index = old.findIndex((a) => a.id === agent.id);
        if (index === -1) {
          return sortAgentsByCreatedAtDesc([agent, ...old]);
        }
        // Startup events can reach the cache before the create response.
        // That response is the original "creating" snapshot; replacing a
        // live entry with it strands the composer in its disabled state.
        return old;
      });
      navigate(
        `${agentRoute(agent.id)}?${agentProjectQuery(scopeKey, agent.projectId)}`
      );
      ensureAuxExpanded(agent.id);
      refreshFiles(agent.id);
    },
    [
      ensureAuxExpanded,
      navigate,
      queryClient,
      refreshFiles,
      scopeKey,
      setCreateOpen,
      setRequestedCreateType,
      setLastUsedAgentType,
    ]
  );

  return {
    openAgent,
    startAgent,
    stopAgent,
    deleteAgent,
    handleAgentCreated,
    closeAgentAndClearSelection,
    ensureAuxExpanded,
  };
}
