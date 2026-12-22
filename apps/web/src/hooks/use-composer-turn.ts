import { useEffect } from "react";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import type { AgentTurnResponse, StreamEntry } from "@dispatch/shared";
import { api } from "@/lib/api";
import { isTurnEntry } from "@/components/app/chat/turn/trace";
import { ACTIVE_TURN_RECONCILE_MS, streamFeedQueryKey } from "./use-stream";

const key = (agentId: string, blockId: string) =>
  [...streamFeedQueryKey(agentId), "composer-turn", blockId] as const;

// The current block can be outside the loaded feed or in a closed thread.
// Update only mounted readers, without subscribing to the whole discussion.
export function updateComposerTurn(client: QueryClient, entry: StreamEntry) {
  if (!isTurnEntry(entry)) return;
  const queryKey = key(entry.block.turn.agentId, entry.block.id);
  if (client.getQueryState(queryKey)) client.setQueryData(queryKey, entry);
}

export function useComposerTurn(
  agentId: string,
  blockId: string,
  active: boolean
) {
  const client = useQueryClient();
  const queryKey = key(agentId, blockId);
  const { data, refetch } = useQuery({
    queryKey,
    queryFn: async () => {
      const before = client.getQueryState(queryKey)?.dataUpdateCount;
      const { entry } = await api<AgentTurnResponse>(
        `/api/v1/agents/${encodeURIComponent(agentId)}/turn`
      );
      // A step may have landed during the initial read or a reconnect.
      if (client.getQueryState(queryKey)?.dataUpdateCount !== before)
        return (
          client.getQueryData<AgentTurnResponse["entry"]>(queryKey) ?? null
        );
      return entry?.block.id === blockId &&
        entry.block.turn?.agentId === agentId
        ? entry
        : null;
    },
    enabled: !!blockId,
    gcTime: 0,
    refetchInterval: active ? ACTIVE_TURN_RECONCILE_MS : false,
  });
  // The agent and the answer arrive in separate events. Recover a missed
  // final event, but never infer a successful answer from the agent going idle.
  const settling = !!blockId && !active && !data?.block.turn?.settled;
  useEffect(() => {
    if (settling) void refetch();
  }, [refetch, settling]);
  return data && isTurnEntry(data) && (active || data.block.turn.settled)
    ? data.block
    : null;
}
