import type { Placement } from "@dispatch/runner-protocol/contract";
import path from "node:path";
export type WorkspaceTargetAgent = {
  cwd: string | null;
  placement?: Placement;
  worktreePath: string | null;
  baseBranch: string | null;
  workspacePath?: string | null;
  workspaceBaseBranch?: string | null;
  gitContext?: {
    worktreePath: string;
    isWorktree: boolean;
  } | null;
};

type RecordedCheckout = Pick<
  WorkspaceTargetAgent,
  "cwd" | "worktreePath" | "workspacePath" | "gitContext"
>;

/** Recorded paths are display metadata; all filesystem operations still use the runner. */
export function recordedCheckoutDirectory<T extends RecordedCheckout>(
  agent: T
): string | null {
  return agent.workspacePath ?? agent.worktreePath ?? agent.cwd;
}
export function resolveLaunchLocation(directory: string): string {
  return path.resolve(directory);
}
