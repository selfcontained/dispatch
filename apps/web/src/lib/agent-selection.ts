import { projectIdsForScope } from "./project-scope";
import type { Agent } from "@/components/app/types";
import { agentScopeProjectId } from "@/lib/agent-lineage";

/**
 * Live list membership and scope both matter; a foreign agent can exist.
 * Scope follows the agent's sidebar card, so a child is in its parent's scope.
 */
export function isAgentInScope(
  agent: Agent,
  scopeKey: string | null,
  agents: readonly Agent[]
) {
  const ids = projectIdsForScope(scopeKey);
  return (
    agent.status !== "archiving" &&
    (!ids.size ||
      ids.has(agentScopeProjectId(agent, agents) ?? "") ||
      // An older link or bookmark may carry a child's own row project; keep
      // the live session open rather than treating it as gone.
      ids.has(agent.projectId ?? ""))
  );
}
