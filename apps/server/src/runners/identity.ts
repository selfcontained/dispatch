import type { Pool } from "pg";
import {
  RunnerCallError,
  placementOf,
  runnerIdFromWire,
  type Placement,
} from "@dispatch/runner-protocol/contract";

export type RunnerIdentity = {
  id: string;
  name: string;
  builtIn: boolean;
  enabled: boolean;
  revoked: boolean;
};
export type RunnerIdentitySnapshot = {
  runners: readonly RunnerIdentity[];
  defaultRunnerId: string | null;
};

/** Identity comes only from durable registrations; an empty installation is valid. */
export class RunnerIdentities {
  private snapshot: RunnerIdentitySnapshot = {
    runners: [],
    defaultRunnerId: null,
  };
  get current(): RunnerIdentitySnapshot {
    return this.snapshot;
  }
  async load(pool: Pick<Pool, "query">): Promise<void> {
    const { rows } = await pool.query<{
      id: string;
      name: string;
      built_in: boolean;
      enabled: boolean;
      revoked_at: Date | null;
      default_runner_id: string | null;
    }>(
      "SELECT id,name,built_in,enabled,revoked_at,(SELECT default_runner_id FROM runner_selection WHERE id=1) AS default_runner_id FROM runner_registrations ORDER BY created_at,id"
    );
    this.snapshot = {
      runners: rows.map((row) => ({
        id: row.id,
        name: row.name,
        builtIn: row.built_in,
        enabled: row.enabled,
        revoked: row.revoked_at !== null,
      })),
      defaultRunnerId: rows[0]?.default_runner_id ?? null,
    };
  }
  builtIn(): RunnerIdentity | undefined {
    return this.snapshot.runners.find((runner) => runner.builtIn);
  }
  defaultPlacement(): Placement {
    const id = this.snapshot.defaultRunnerId;
    if (!id)
      throw new RunnerCallError({
        code: "unavailable",
        message: "No default runner is selected.",
      });
    return placementOf(runnerIdFromWire(id));
  }
  async selectDefault(
    pool: Pick<Pool, "query">,
    runnerId: string | null
  ): Promise<void> {
    await pool.query(
      "INSERT INTO runner_selection(id,default_runner_id) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET default_runner_id=EXCLUDED.default_runner_id",
      [runnerId]
    );
    await this.load(pool);
  }
}

/** The process composition loads this before starting any runner or request writer. */
export const runnerIdentities = new RunnerIdentities();
