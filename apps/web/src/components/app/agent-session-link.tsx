import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useAgentRecord, useAgentScopeProjectId } from "@/hooks/use-agent-tree";
import { useProjectScope } from "@/hooks/use-projects";
import { agentHistoryRoute, agentRoute } from "@/lib/agent-routes";
import { agentProjectQuery } from "@/lib/project-scope";
import { cn } from "@/lib/utils";

/** A passive identity opens the exact session, independent of its tree or name. */
export function AgentSessionLink({
  agentId,
  name,
  projectId,
  children,
  className,
  decorative = true,
}: {
  agentId: string;
  name?: string | null;
  projectId?: string | null;
  /** An avatar or other decorative identity; omitted for the current name. */
  children?: ReactNode;
  className?: string;
  decorative?: boolean;
}) {
  const agent = useAgentRecord(agentId);
  const scope = useProjectScope();
  const label = agent?.name?.trim() || name?.trim() || "Agent";
  const scopedProject = useAgentScopeProjectId(agentId);
  const project =
    scopedProject !== undefined
      ? scopedProject
      : agent?.projectId !== undefined
        ? agent.projectId
        : projectId !== undefined
          ? projectId
          : scope.scopeKey;
  const query = agentProjectQuery(scope.scopeKey, project);
  const route = agent?.archived
    ? agentHistoryRoute(agentId)
    : agentRoute(agentId);
  return (
    <Link
      to={`${route}?${query}`}
      aria-label={`Open ${label} session`}
      className={cn("rounded-sm hover:underline focus-ring", className)}
      draggable={false}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      {children ? (
        <span aria-hidden={decorative || undefined} className="contents">
          {children}
        </span>
      ) : (
        label
      )}
    </Link>
  );
}
