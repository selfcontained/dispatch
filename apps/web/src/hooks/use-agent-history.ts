import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type {
  HistoryArchiveCleanup,
  HistoryChildAgent,
  HistoryFile,
  HistoryTokenUsage,
} from "../../../server/src/routes/activity/history-wire";

import { api } from "@/lib/api";
import { getRangeBounds, type ActivityRange } from "@/hooks/use-activity";

const HISTORY_QUERY_OPTIONS = {
  staleTime: 60_000,
};

// ── Types ──────────────────────────────────────────────────────────

export type {
  HistoryArchiveCleanup,
  HistoryChildAgent,
  HistoryFile,
  HistoryTokenUsage,
};

export type HistoryAgent = {
  id: string;
  name: string;
  type: string;
  status: string;
  cwd: string;
  project?: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  gitContext: {
    repoRoot: string;
    branch: string;
    worktreePath: string;
    worktreeName: string;
    isWorktree: boolean;
  } | null;
  createdAt: string;
  updatedAt: string;
  durationMs: number;
  totalTokens: number;
  archiveCleanup?: HistoryArchiveCleanup | null;
  children: HistoryChildAgent[];
  groupTotalTokens: number;
};

export type HistoryAgentsResponse = {
  agents: HistoryAgent[];
  total: number;
  limit: number;
  offset: number;
};

export type HistoryAgentDetail = {
  agent: Omit<HistoryAgent, "durationMs" | "totalTokens">;
  tokenUsage: HistoryTokenUsage;
  files: HistoryFile[];
};

// ── Filters ────────────────────────────────────────────────────────

export type HistoryFilters = {
  search: string;
  type: string;
  project: string;
  range: ActivityRange;
  sort: string;
  order: "asc" | "desc";
  offset: number;
};

function buildParams(filters: HistoryFilters): string {
  const params = new URLSearchParams();
  if (filters.search) params.set("search", filters.search);
  if (filters.type) params.set("type", filters.type);
  if (filters.project) params.set("project", filters.project);
  const { start, end } = getRangeBounds(filters.range);
  if (start) params.set("start", start);
  if (end) params.set("end", end);
  params.set("sort", filters.sort);
  params.set("order", filters.order);
  params.set("limit", "50");
  if (filters.offset > 0) params.set("offset", String(filters.offset));
  return params.toString();
}

// ── Hooks ──────────────────────────────────────────────────────────

export function useHistoryProjects() {
  return useQuery<string[]>({
    queryKey: ["history", "projects"],
    queryFn: async () => {
      const payload = await api<{ projects: string[] }>(
        "/api/v1/history/projects"
      );
      return payload.projects;
    },
    ...HISTORY_QUERY_OPTIONS,
  });
}

export function useHistoryAgents(filters: HistoryFilters) {
  return useQuery<HistoryAgentsResponse>({
    queryKey: ["history", "agents", filters],
    queryFn: () =>
      api<HistoryAgentsResponse>(
        `/api/v1/history/agents?${buildParams(filters)}`
      ),
    ...HISTORY_QUERY_OPTIONS,
  });
}

export function useHistoryAgentDetail(agentId: string | null) {
  return useQuery<HistoryAgentDetail>({
    queryKey: ["history", "agent", agentId],
    queryFn: () => api<HistoryAgentDetail>(`/api/v1/history/agents/${agentId}`),
    enabled: !!agentId,
    ...HISTORY_QUERY_OPTIONS,
  });
}

export function useRetryArchiveCleanup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (agentId: string) =>
      api<{ ok: true; cleanup: HistoryArchiveCleanup }>(
        `/api/v1/history/agents/${encodeURIComponent(agentId)}/retry-cleanup`,
        { method: "POST" }
      ),
    onSettled: (_data, _error, agentId) => {
      void queryClient.invalidateQueries({ queryKey: ["history", "agents"] });
      void queryClient.invalidateQueries({
        queryKey: ["history", "agent", agentId],
        exact: true,
      });
    },
  });
}

export function useDiscardArchiveCleanup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (agentId: string) =>
      api<{ ok: true }>(
        `/api/v1/history/agents/${encodeURIComponent(agentId)}/discard-cleanup`,
        { method: "POST" }
      ),
    onSettled: (_data, _error, agentId) => {
      void queryClient.invalidateQueries({ queryKey: ["history", "agents"] });
      void queryClient.invalidateQueries({
        queryKey: ["history", "agent", agentId],
        exact: true,
      });
    },
  });
}
