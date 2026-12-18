import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Square } from "lucide-react";

import type { Agent } from "@/components/app/types";
import { IconButton } from "@/components/ui/icon-button";
import { Spinner } from "@/components/ui/spinner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { api } from "@/lib/api";

type StopRequest = { agentId: string; blockId: string };
type RequestState = { blockId: string; status: "stopping" | "unconfirmed" };

/** Stop the page agent, or choose a delivery agent in a reply thread. */
export function StopTurnButton({
  agents,
  selectedAgentId,
  selectedAgentOnly = false,
  onError,
  onStart,
}: {
  agents: readonly Agent[];
  selectedAgentId: string | null;
  selectedAgentOnly?: boolean;
  onError: (message: string) => void;
  onStart?: () => void;
}): JSX.Element {
  const [requests, setRequests] = useState<Record<string, RequestState>>({});
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const timers = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const pendingTimers = timers.current;
    return () => {
      for (const timer of pendingTimers.values()) window.clearTimeout(timer);
    };
  }, []);

  const turns = useMemo(
    () =>
      agents
        .filter(
          (agent) =>
            (!selectedAgentOnly || agent.id === selectedAgentId) &&
            agent.status === "running" &&
            (agent.inputState?.active ?? Boolean(agent.currentTurn))
        )
        .sort((a, b) =>
          a.id === selectedAgentId ? -1 : b.id === selectedAgentId ? 1 : 0
        ),
    [agents, selectedAgentId, selectedAgentOnly]
  );
  useEffect(() => {
    for (const [id, timer] of timers.current) {
      if (!turns.some((agent) => agent.id === id)) {
        window.clearTimeout(timer);
        timers.current.delete(id);
      }
    }
    setRequests((previous) => {
      const next = Object.fromEntries(
        Object.entries(previous).filter(([id]) =>
          turns.some((agent) => agent.id === id)
        )
      );
      return Object.keys(next).length === Object.keys(previous).length
        ? previous
        : next;
    });
    if (turns.length < 2) setMenuOpen(false);
  }, [turns]);
  const cancel = useMutation<unknown, Error, StopRequest>({
    mutationFn: ({ agentId }) =>
      api(`/api/v1/agents/${encodeURIComponent(agentId)}/runtime/cancel`, {
        method: "POST",
      }),
    onError: (error, { agentId, blockId }) => {
      window.clearTimeout(timers.current.get(agentId));
      timers.current.delete(agentId);
      setRequests((previous) => ({
        ...previous,
        [agentId]: { blockId, status: "unconfirmed" },
      }));
      onError(`Couldn't stop the turn: ${error.message}`);
    },
  });

  function stop(agent: Agent): void {
    onStart?.();
    const blockId = agent.currentTurn?.blockId ?? "runtime";
    window.clearTimeout(timers.current.get(agent.id));
    setRequests((previous) => ({
      ...previous,
      [agent.id]: { blockId, status: "stopping" },
    }));
    timers.current.set(
      agent.id,
      window.setTimeout(() => {
        setRequests((previous) => ({
          ...previous,
          [agent.id]: { blockId, status: "unconfirmed" },
        }));
        timers.current.delete(agent.id);
      }, 10_000)
    );
    cancel.mutate({ agentId: agent.id, blockId });
  }

  function stateOf(agent: Agent): RequestState["status"] | null {
    const request = requests[agent.id];
    return request?.blockId === (agent.currentTurn?.blockId ?? "runtime")
      ? request.status
      : null;
  }

  const single = turns.length === 1 ? turns[0] : null;
  const singleState = single ? stateOf(single) : null;
  const label = single
    ? singleState === "stopping"
      ? `Stopping ${single.name}…`
      : singleState === "unconfirmed"
        ? `Stop unconfirmed. Retry for ${single.name}`
        : `Stop ${single.name}'s turn`
    : turns.length
      ? `Choose an agent to stop (${turns.length} active)`
      : "No active turns";
  const button = (
    <IconButton
      ref={triggerRef}
      size="icon-round"
      className="rounded-md bg-surface-hover hover:bg-muted disabled:pointer-events-auto"
      onClick={single ? () => stop(single) : undefined}
      disabled={turns.length === 0 || singleState === "stopping"}
      data-testid="chat-stop-turn"
      data-active={turns.length > 0 ? "true" : undefined}
      label={label}
      aria-haspopup={turns.length > 1 ? "menu" : undefined}
    >
      {singleState === "stopping" ? (
        <Spinner />
      ) : (
        // One round shape whatever the count; with several turns open the
        // label says so and a press opens the menu to choose one.
        <Square className="!size-icon-sm fill-current" aria-hidden="true" />
      )}
    </IconButton>
  );

  if (selectedAgentOnly) return button;

  return (
    <DropdownMenu
      open={turns.length > 1 && menuOpen}
      onOpenChange={(open) => setMenuOpen(open && turns.length > 1)}
    >
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="top"
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-64 min-w-0 max-w-[calc(100vw-1rem)] overflow-x-hidden overflow-y-auto"
        onCloseAutoFocus={(event) => {
          if (turns.length > 1) return;
          event.preventDefault();
          if (turns.length === 1 && !triggerRef.current?.disabled) {
            triggerRef.current?.focus();
          } else {
            const form = triggerRef.current?.closest("form");
            const input = form?.querySelector<HTMLElement>(
              '[data-testid="chat-composer-input"]:not([disabled])'
            );
            (
              input ??
              form?.querySelector<HTMLElement>("button:not([disabled])")
            )?.focus();
          }
        }}
      >
        {turns.map((agent) => {
          const state = stateOf(agent);
          return (
            <DropdownMenuItem
              key={agent.id}
              data-testid={`chat-stop-agent-${agent.id}`}
              disabled={state === "stopping"}
              onSelect={() => stop(agent)}
              className="flex items-center gap-2"
            >
              <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{agent.name}</span>
              {agent.id === selectedAgentId && (
                <span className="text-body-sm text-muted-foreground">
                  current
                </span>
              )}
              {state === "stopping" && (
                <Spinner className="size-3" label="Stopping" />
              )}
              {state === "unconfirmed" && (
                <span className="text-body-sm text-muted-foreground">
                  retry
                </span>
              )}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
