import type { Location } from "../runners/saved-location.js";
import type { Effort } from "@dispatch/shared";
/**
 * Task wire types — what the API returns and the web client reads. Kept
 * dependency-free so `apps/web` can `import type` them directly, the way
 * `brain/types.ts` is shared.
 *
 * A task belongs to a project and sits in one of the project's columns. It
 * outlives the agents that work it: every assignment is a `TaskAgent`, the
 * current one is `assignedAgentId`.
 */

export type TaskAgentType = "claude" | "codex" | "opencode";

/** What a column does when a task enters it: launch a template for it. */
export type TaskColumnTrigger = {
  templateId: string;
  /** Absent on legacy triggers, which follow their template. */
  location?: Pick<Location, "runner">;
  /** Resolved for board reads; absent from the stored trigger. */
  templateName?: string | null;
  /** Override the template's agent type; null keeps the template's. */
  agentType: TaskAgentType | null;
  /** Override the template's model; null keeps the template's. */
  model: string | null;
  /** Override the template effort; omitted or null inherits it. */
  effort?: Effort | null;
  /** Assign the launched agent to the task and show it on the card. */
  assign: boolean;
  /** Also fire when a task is created directly in this column. */
  fireOnCreate: boolean;
};

export type TaskColumn = {
  id: string;
  projectId: string;
  /** Stable slug, unique within the project; what agents name in `column`. */
  key: string;
  name: string;
  position: number;
  /** Entering this column sets `completedAt`; leaving it clears it. */
  isDone: boolean;
  trigger: TaskColumnTrigger | null;
  capacity: number | null;
  /** All non-archived tasks, independent of board filters. */
  activeTaskCount: number;
  createdAt: string;
  updatedAt: string;
};

export type TaskActor =
  | { kind: "user" }
  | { kind: "agent"; agentId: string }
  | { kind: "system" };

export type TaskLink = {
  kind: "pr" | "branch" | "url";
  url: string | null;
  label: string;
};

export type TaskLabel = { name: string; color: string };

export type TaskGoalState = "open" | "completed" | "retired";

/** One verifiable outcome of a task; ordered by `position`. */
export type TaskGoal = {
  id: string;
  title: string;
  state: TaskGoalState;
  position: number;
};

/** Board-row progress: retired goals count in neither number. */
export type TaskGoalCounts = { completed: number; total: number };

export type Task = {
  labels?: TaskLabel[];
  /** Completed vs. current (non-retired) goals; total 0 hides progress. */
  goalCounts?: TaskGoalCounts;
  id: string;
  projectId: string;
  columnId: string;
  title: string;
  /** Markdown; doubles as the briefing a launched agent receives. */
  body: string;
  /** Manual order within the column; lower first. */
  position: number;
  assignedAgentId: string | null;
  links: TaskLink[];
  /** Full template override; null inherits each column’s automation. */
  launchTemplateId: string | null;
  /**
   * Runtime override for this task's trigger launches only; null inherits
   * the launch template / column automation. Never edits either.
   */
  launchAgentType: TaskAgentType | null;
  /** Explicit model for `launchAgentType`; set exactly when it is. */
  launchModel: string | null;
  createdBy: TaskActor;
  /**
   * The current column entry's last trigger failure not followed by a
   * successful launch; a move or successful launch clears the badge.
   */
  latestFailure: { reason: string; at: string } | null;
  /** The current column trigger is starting an agent. */
  launching: { templateId: string; at: string } | null;
  archivedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TaskAgentRole = "trigger" | "manual" | "self";

/** One agent's assignment to a task; history is kept after reassignment. */
export type TaskAgent = {
  taskId: string;
  agentId: string;
  role: TaskAgentRole;
  /** The column whose trigger launched it, for `role: "trigger"`. */
  columnId: string | null;
  assignedAt: string;
};

export type TaskEventKind =
  | "archived"
  | "restored"
  | "created"
  | "updated"
  | "moved"
  | "assigned"
  | "unassigned"
  | "trigger_launching"
  | "trigger_launched"
  | "trigger_failed"
  | "agent_launched"
  | "agent_removed"
  | "link_added"
  | "goals_changed";

export type TaskEvent = {
  id: string;
  taskId: string;
  kind: TaskEventKind;
  actor: TaskActor;
  /**
   * Per kind: moved {fromColumnId, toColumnId}; assigned/unassigned/
   * agent_removed {agentId, role}; trigger_launching {templateId};
   * trigger_launched/agent_launched
   * {agentId, templateId};
   * trigger_failed {templateId, reason}; link_added {link}; updated {fields};
   * goals_changed {changes: TaskGoalChange[]}.
   */
  data: Record<string, unknown>;
  createdAt: string;
};

export type TaskAttachment = {
  id: number;
  name: string;
  mimeType: string;
  size: number;
  url: string;
};

/** One goal edit as recorded in a `goals_changed` event. */
export type TaskGoalChange = {
  goalId: string;
  op: "added" | "renamed" | "completed" | "reopened" | "retired";
  title: string;
  /** The previous title, for `renamed`. */
  fromTitle?: string;
  /** The previous state, for state changes. */
  fromState?: TaskGoalState;
};

export type TaskDetail = Task & {
  /** Every goal in order, retired ones included. */
  goals: TaskGoal[];
  attachments: TaskAttachment[];
  agents: TaskAgent[];
  events: TaskEvent[];
};

export type TaskBoard = {
  /** Hidden choices remain assigned to existing tasks and can be restored. */
  hiddenLabels?: TaskLabel[];
  labels?: TaskLabel[];
  projectId: string;
  columns: TaskColumn[];
  tasks: Task[];
};

export type CreateTaskInput = {
  /** Replace labels; omit to preserve. New names: 1–16 characters (existing names preserved); at most 20. */
  labels?: TaskLabel[];
  launchTemplateId?: string | null;
  launchAgentType?: TaskAgentType | null;
  launchModel?: string | null;
  projectId: string;
  title: string;
  body?: string;
  /** Defaults to the project's first column. */
  columnId?: string;
  /** Defaults to the top of the column. */
  position?: number;
  /** Initial goal titles, in order. */
  goals?: string[];
};

/** One edit to an existing goal: a new title and/or a state action. */
export type TaskGoalEdit = {
  goalId: string;
  title?: string;
  action?: "complete" | "reopen" | "retire";
};

export type UpdateTaskInput = {
  /** Replace labels; omit to preserve. New names: 1–16 characters (existing names preserved); at most 20. */
  labels?: TaskLabel[];
  launchTemplateId?: string | null;
  /** Omit to keep; null clears the runtime and its model override. */
  launchAgentType?: TaskAgentType | null;
  /** Omit to keep. Required with a runtime; null only alongside a null runtime. */
  launchModel?: string | null;
  /** Relative insertion anchor; null appends. Takes precedence over position. */
  beforeId?: string | null;
  title?: string;
  body?: string;
  /** A change here is a move and may fire the destination column's trigger. */
  columnId?: string;
  position?: number;
  assignedAgentId?: string | null;
  links?: TaskLink[];
  /**
   * Legacy input, accepted for compatibility. It cannot bypass the active
   * agent guard; stop the current agent before launching a replacement.
   */
  confirmRelaunch?: boolean;
};

export type LaunchTaskAgentInput = {
  templateId: string;
  agentType?: TaskAgentType | null;
  model?: string | null;
  effort?: Effort | null;
};

export type CreateTaskColumnInput = {
  name: string;
  key?: string;
  position?: number;
  isDone?: boolean;
  capacity?: number | null;
  trigger?: TaskColumnTrigger | null;
};

export type UpdateTaskColumnInput = Partial<CreateTaskColumnInput>;
