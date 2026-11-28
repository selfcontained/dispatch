/** Controller-recorded display metadata, without probing a runner's filesystem. */
export type RecordedCheckout = {
  cwd: string | null;
  worktreePath: string | null;
  workspacePath?: string | null;
  gitContext?: { worktreePath: string; isWorktree: boolean } | null;
};

export function recordedCheckoutDirectory(agent: RecordedCheckout) {
  return agent.workspacePath ?? agent.worktreePath ?? agent.cwd;
}

export function recordedDiffDirectory(agent: RecordedCheckout) {
  return (
    agent.workspacePath ??
    agent.worktreePath ??
    (agent.gitContext?.isWorktree ? agent.gitContext.worktreePath : null) ??
    agent.cwd
  );
}
