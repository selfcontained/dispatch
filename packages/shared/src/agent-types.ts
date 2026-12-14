/**
 * The agent-type table.
 *
 * Both apps have to agree on this member list: the server validates settings,
 * job and persona launches against it, and the web client builds its agent
 * pickers and settings toggles from it. The server re-exports these constants
 * and predicates alongside its server-only plugin-agent subset.
 */

export const AGENT_TYPES = [
  "claude",
  "codex",
  "opencode",
  "antigravity",
] as const;
export type AgentType = (typeof AGENT_TYPES)[number];

// Agent types that run an AI engine — eligible for jobs, review assignment,
// and persona launches. Every agent type is one now; the list stays separate
// so its importers keep their meaning.
export const CLI_AGENT_TYPES = [
  "claude",
  "codex",
  "opencode",
  "antigravity",
] as const;
export type CliAgentType = (typeof CLI_AGENT_TYPES)[number];

export function isCliAgentType(value: unknown): value is CliAgentType {
  return (
    typeof value === "string" && CLI_AGENT_TYPES.includes(value as CliAgentType)
  );
}

export function isAgentType(value: unknown): value is AgentType {
  return typeof value === "string" && AGENT_TYPES.includes(value as AgentType);
}

export function sanitizeEnabledAgentTypes(value: unknown): AgentType[] {
  if (!Array.isArray(value)) return [...AGENT_TYPES];
  const unique = value
    .filter(isAgentType)
    .filter((type, index, types) => types.indexOf(type) === index);
  return unique.length > 0 ? unique : [...AGENT_TYPES];
}

/** An engine-owned effort value, validated against its model capabilities. */
export type Effort = string;

/** Launch response speed tier; standard is the default for new agents. */
export const AGENT_SPEEDS = ["standard", "fast", "ultrafast"] as const;
export type AgentSpeed = (typeof AGENT_SPEEDS)[number];

export type AgentWorktreeStatus = {
  hasWorktree: boolean;
  hasUnmergedCommits: boolean;
  hasUncommittedChanges: boolean;
  worktreePath: string | null;
  branchName: string | null;
  changedFiles: string[];
  uncommittedFiles: string[];
};

export type AgentArchivePreview = {
  worktreeStatus: AgentWorktreeStatus | null;
  worktreeStatusUnreadable?: true;
  subAgentCount: number;
  cleanupDescriptions: string[];
};
