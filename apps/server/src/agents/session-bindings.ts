import type { Pool } from "pg";
import type { SessionBindingRow } from "@dispatch/runner-host";
/**
 * Every live local agent row, archives still in progress included. Deleted
 * rows are done unless their checkout cleanup is still pending.
 */
export async function readSessionBindingRows(
  pool: Pick<Pool, "query">,
  runnerId: string
): Promise<SessionBindingRow[]> {
  const { rows } = await pool.query<SessionBindingRow>(
    `SELECT id, cwd,
            worktree_path AS "worktreePath",
            worktree_branch AS "worktreeBranch",
            base_branch AS "baseBranch",
            workspace_path AS "workspacePath",
            launch_cwd AS "launchCwd",
            git_context->>'repoRoot' AS "repositoryRoot"
       FROM agents
      WHERE (deleted_at IS NULL OR runner_cleanup_pending) AND runner_id = $1
      ORDER BY created_at, id`,
    [runnerId]
  );
  return rows;
}
