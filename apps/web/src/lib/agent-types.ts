/**
 * Agent-type tables and predicates shared with the API server. Display labels
 * and web-only helpers live here.
 */
import type { AgentType } from "@dispatch/shared";

export {
  AGENT_TYPES,
  CLI_AGENT_TYPES,
  isAgentType,
  isCliAgentType,
  sanitizeEnabledAgentTypes,
  type AgentType,
  type CliAgentType,
} from "@dispatch/shared";

export const AGENT_TYPE_LABELS: Record<AgentType, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};

export function sortAgentTypes<T extends AgentType>(types: T[]): T[] {
  return [...types].sort((a, b) =>
    AGENT_TYPE_LABELS[a].localeCompare(AGENT_TYPE_LABELS[b])
  );
}
