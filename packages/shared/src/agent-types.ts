/**
 * The agent-type table.
 *
 * Both apps have to agree on this member list: the server validates settings,
 * job and persona launches against it, and the web client builds its agent
 * pickers and settings toggles from it. Predicates and the server-only
 * plugin-agent subset stay in `apps/server/src/shared/agent-types.ts`, which
 * re-exports these so its existing importers are untouched.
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

/** An engine-owned effort value, validated against its model capabilities. */
export type Effort = string;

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
