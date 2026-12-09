/*
 * The one-time binding import's app side: what the agent rows already record
 * about each local session's checkout, sent to the local runner over the
 * launcher pipe. The rows give facts; the runner decides ownership with Git
 * (`packages/runner/src/local/bindings.ts`), and never replaces a binding it
 * already holds, so the same list is sent at every start.
 *
 * The worktree claim reproduces main's archive exactly: main removes
 * `worktree_path` and nothing else (`cleanupAgentWorktree` in main's
 * `agents/archive.ts`), whatever `cwd` or `workspace_path` say. So a row
 * claims a worktree only when `worktree_path` is set; a moved workspace is a
 * current path, never a removable one.
 */

export type SessionBindingRow = {
  id: string;
  cwd: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  baseBranch: string | null;
  workspacePath: string | null;
  launchCwd?: string | null;
  repositoryRoot?: string | null;
};

/**
 * One session's checkout facts, structurally the launcher's `LauncherBinding`
 * (only `runners/local.ts` may import the launcher; its option type checks
 * the match).
 */
export type LocalBinding = {
  session: string;
  path: string;
  iconRoot?: string;
  currentPath: string | null;
  worktree: {
    path: string;
    branch: string | null;
    base: string | null;
  } | null;
};

const text = (value: string | null) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

/**
 * One local row's binding, or null when it has no checkout directory.
 */
export function bindingFromRow(row: SessionBindingRow): LocalBinding | null {
  // Paths are filesystem identities, not labels: main preserves their bytes.
  const cwd = row.cwd;
  if (!cwd) return null;
  const worktreePath = row.worktreePath;
  const workspacePath = row.workspacePath;
  return {
    session: row.id,
    path: cwd,
    iconRoot: row.launchCwd ?? row.repositoryRoot ?? cwd,
    currentPath: workspacePath && workspacePath !== cwd ? workspacePath : null,
    worktree: worktreePath
      ? {
          path: worktreePath,
          branch: text(row.worktreeBranch),
          base: text(row.baseBranch),
        }
      : null,
  };
}
