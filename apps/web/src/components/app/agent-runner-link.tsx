import { Link } from "react-router-dom";

import type { Agent } from "./types";
import { useRunners } from "@/hooks/use-runners";
import { cn } from "@/lib/utils";

/** Directory polling belongs to the dashboard; both metadata surfaces share it. */
export function AgentRunnerLink({
  agent,
  chip = false,
}: {
  agent: Agent;
  chip?: boolean;
}): JSX.Element | null {
  const { data: runners } = useRunners({ enabled: false });
  if (!runners || runners.length < 2) return null;
  const runner = runners.find((entry) => entry.id === agent.runnerId);
  if (!runner) return null;
  const status = runner.status ?? "pending";
  const label = `${runner.name} · ${status === "pending" ? "waiting" : status}`;
  return (
    <Link
      to={`/settings/runners?${new URLSearchParams({ runner: runner.id })}`}
      title={label}
      aria-label={label}
      data-testid="agent-runner-link"
      onClick={(event) => event.stopPropagation()}
      className={cn(
        "inline-flex shrink-0 max-w-[50%] items-center gap-1.5 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        chip && "h-6 max-w-28 px-2 text-label-sm hover:bg-accent"
      )}
    >
      <span
        aria-hidden="true"
        data-testid="agent-runner-dot"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          status === "online"
            ? "bg-status-working"
            : status === "pending"
              ? "bg-status-waiting"
              : "bg-danger"
        )}
      />
      <span className="truncate">{runner.name}</span>
    </Link>
  );
}
