/**
 * Agent-type tables and predicates, re-exported from the shared server
 * module so the web client always matches what the server accepts (see
 * apps/server/src/shared/agent-types.ts). Display labels and web-only
 * helpers live here.
 */
import type { AgentType } from "../../../server/src/shared/agent-types";

export {
  AGENT_TYPES,
  CLI_AGENT_TYPES,
  isAgentType,
  requiresFullAccessOptIn,
  isCliAgentType,
  sanitizeEnabledAgentTypes,
  type AgentType,
  type CliAgentType,
} from "../../../server/src/shared/agent-types";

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
