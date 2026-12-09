/** The project identity row, by id (`projects`). */
export const PROJECT_IDENTITY_SQL =
  'SELECT repo_root AS "repoRoot", repository FROM projects WHERE id = $1';

/** A session's recorded repository URL, by agent id (its checkout owner's when borrowed). */
export const SESSION_REPOSITORY_SQL =
  "SELECT owner.runner_repository->>'url' AS url FROM agents a JOIN agents owner ON owner.id = COALESCE(a.runner_worktree_owner, a.id) WHERE a.id = $1";

/**
 * SQL twin of the launch-folder identity rule, as an agents relation with a
 * resolved history_identity column. Local folders keep their launch bytes;
 * repository-only projects share their stored key on every runner. Keeping
 * the arms set-based avoids costly scalar subplans (and JIT) on local history.
 */
export const HISTORY_IDENTITY_SQL = `(
  SELECT a.*, CASE WHEN p.repo_root IS NULL AND p.repository IS NOT NULL
      THEN p.repository
      ELSE COALESCE(a.launch_cwd, a.git_context->>'repoRoot', a.cwd) END AS history_identity
  FROM agents a
  LEFT JOIN projects p ON p.id = a.project_id
  WHERE EXISTS (SELECT 1 FROM runner_registrations identity WHERE identity.id = a.runner_id AND identity.built_in)
  UNION ALL
  SELECT a.*, CASE WHEN p.id IS NOT NULL
      THEN COALESCE(p.repo_root, p.repository)
      ELSE owner.runner_repository->>'identityKey' END AS history_identity
  FROM agents a
  LEFT JOIN projects p ON p.id = a.project_id
  LEFT JOIN agents owner ON owner.id = COALESCE(a.runner_worktree_owner, a.id)
  WHERE NOT EXISTS (SELECT 1 FROM runner_registrations identity WHERE identity.id = a.runner_id AND identity.built_in)
)`;
