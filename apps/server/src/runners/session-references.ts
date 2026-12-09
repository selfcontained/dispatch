import type { Pool } from "pg";
export function runnerSessionReferences(pool: Pool) {
  return {
    async ownsSessions(runnerId: string, sessions: string[]) {
      const result = await pool.query(
        "SELECT id FROM agents WHERE runner_id = $1 AND id = ANY($2::text[])",
        [runnerId, sessions]
      );
      return result.rowCount === sessions.length;
    },
    async pruneExpiredRegistrations() {
      await pool.query(
        `DELETE FROM runner_registrations AS registration
        WHERE NOT built_in AND enrolled_at IS NULL AND code_expires_at <= now()
          AND (revoked_at IS NULL OR (
            cleared_at IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM agents
              WHERE runner_id = registration.id
            )
          ))`
      );
    },
  };
}
