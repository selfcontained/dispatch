import type { Pool } from "pg";
import type { RunnerSessionReferences } from "../../src/runners/registrations.js";
/** Enrollment-only fixtures contain no agent sessions. */
export function emptySessionReferences(pool: Pool): RunnerSessionReferences {
  return {
    ownsSessions: async (_runnerId, sessions) => sessions.length === 0,
    async pruneExpiredRegistrations() {
      await pool.query(`DELETE FROM runner_registrations
        WHERE NOT built_in AND enrolled_at IS NULL AND code_expires_at <= now()
          AND (revoked_at IS NULL OR cleared_at IS NOT NULL)`);
    },
  };
}
