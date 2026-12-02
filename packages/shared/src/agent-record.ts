import type { GitContext as AgentGitContext } from "@dispatch/runner-protocol/git-context";
import type { EngineScope } from "@dispatch/runner-protocol/engine-management";
import type { Placement } from "@dispatch/runner-protocol/contract";
import type { Effort } from "./agent-types.js";
import type { AgentInputState } from "./conversation-delivery.js";
/**
 * The agent row as it goes over the wire.
 *
 * `AgentRecord` is the payload of the `snapshot` and `agent.upsert` SSE events
 * and of every `/api/v1/agents` response, so both apps have to agree on it.
 * The server's `apps/server/src/agents/types.ts` re-exports everything here so
 * its existing importers are untouched; the web client derives its lenient
 * `Agent` view from it in `apps/web/src/components/app/types.ts`.
 */

import type { AgentType } from "./agent-types.js";

export type AgentStatus =
  | "creating"
  | "running"
  | "stopping"
  | "stopped"
  | "archiving"
  | "error"
  | "unknown";

export type AgentRole = "standard" | "review";

/**
 * What the agent is doing now, derived by the server each time the record is
 * read (runtime busy state, open questions, the last turn).
 */
export type AgentActivity =
  | "starting"
  | "working"
  | "waiting"
  | "idle"
  | "blocked"
  | "stopped";

export type SetupPhase = "worktree" | "env" | "deps" | "session" | null;

export type ArchivePhase =
  | "archive-hook-running"
  | "archive-launch-complete"
  | "archive-hooks-complete"
  | "stopping"
  | "worktree-check"
  | "worktree-cleanup"
  | "finalizing"
  | null;

export type WorktreeCleanupMode = "auto" | "keep" | "force";

export type { GitContext as AgentGitContext } from "@dispatch/runner-protocol/git-context";

export type AgentCurrentTurn = {
  streamId?: string;
  blockId: string;
  threadId: string | null;
};

export type AgentRecord = {
  projectId?: string | null;
  id: string;
  name: string;
  type: AgentType;
  role: AgentRole;
  status: AgentStatus;
  placement: Placement;
  /** Engine-management destination, supplied by the client projection. */
  engineScope?: EngineScope;
  /** Runner directory identity, supplied by the client projection. */
  runnerId?: string;
  /**
   * The checkout is on the machine Dispatch serves from, so a desktop there
   * can open it (Open in IDE). Supplied by the client projection.
   */
  checkoutOnServerHost?: boolean;
  cwd: string;
  /** Directory requested at creation, before any managed worktree changed cwd. */
  launchCwd?: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  /**
   * Where the agent is working now, set when it moved after launch (a worktree
   * it created, another repo). Null means it is still in its worktree or cwd.
   */
  workspacePath: string | null;
  /** The branch a moved workspace diffs against. */
  workspaceBaseBranch: string | null;
  simulatorUdid: string | null;
  filesDir: string | null;
  agentArgs: string[];
  model: string | null;
  /** Explicit launch selections, independent of the settings the engine reports. */
  requestedModel?: string | null;
  requestedEffort?: Effort | null;
  /** Resolved launch effort; null leaves the engine settings in control. */
  effort?: Effort | null;
  fullAccess: boolean;
  setupPhase: SetupPhase;
  archivePhase: ArchivePhase;
  archiveCleanupMode: WorktreeCleanupMode | null;
  lastError: string | null;
  /** Live host reattachment progress; absent for agents with a healthy connection. */
  reconnect?: {
    phase: "trying" | "waiting";
    nextRetryAt: string | null;
  } | null;
  activity: AgentActivity;
  /**
   * The turn the agent is running right now, while `activity` is
   * `working`: its block, and the thread that block sits in (null when it
   * is in the main column). Null otherwise.
   */
  currentTurn: AgentCurrentTurn | null;
  /** Live per-recipient delivery capability and conversation. */
  inputState?: AgentInputState;
  gitContext: AgentGitContext | null;
  gitContextStale: boolean;
  gitContextUpdatedAt: string | null;
  persona: string | null;
  parentAgentId: string | null;
  /**
   * The agent that ran launch_agent to create this one. Set for every agent-originated launch, including
   * `child: false` launches whose `parentAgentId` is deliberately null.
   */
  launchedByAgentId: string | null;
  personaContext: string | null;
  reviewAgentType: AgentType | null;
  baseBranch: string | null;
  templateId: string | null;
  /** Present when this agent was spawned for a job run. */
  jobRun?: {
    continuationEnabled: boolean;
    iteration: number | null;
    maxIterations: number | null;
  } | null;
  cliSessionId: string | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * The agent row as it goes out on the `snapshot` and `agent.upsert` SSE
 * events: every publish site runs the record through the server's
 * `withStreamFlag` first, so `hasStream` is always present on the stream.
 * REST responses carry it too, but those are separate contracts — see
 * `apps/server/src/routes/agents/`.
 */
export type StreamedAgentRecord = AgentRecord & { hasStream: boolean };

/** A stable identity, including agents no longer present in the live directory. */
export type AgentIdentityRecord = Pick<
  AgentRecord,
  "id" | "name" | "type" | "model" | "persona" | "parentAgentId" | "createdAt"
> & {
  projectId: string | null;
  archived: boolean;
  seat: number | null;
  rootId: string | null;
};
