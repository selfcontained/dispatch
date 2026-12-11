import { readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Pool } from "pg";

import { setupTestDb, teardownTestDb, runTestMigrations } from "./setup.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(__dirname, "../../src/db/migrations");

let pool: Pool;

beforeAll(async () => {
  pool = await setupTestDb({ schema: "empty" });
});

afterAll(async () => {
  await teardownTestDb();
});

describe("migrations", () => {
  it("uses a unique numeric prefix for each migration", () => {
    const prefixes = readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => name.split("_", 1)[0]);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it("should apply cleanly to a fresh database", async () => {
    await runTestMigrations();

    // Verify core tables exist
    const tables = await pool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' ORDER BY table_name`
    );
    const tableNames = tables.rows.map(
      (r: { table_name: string }) => r.table_name
    );
    expect(tableNames).toContain("agents");
    expect(tableNames).toContain("files");
    expect(tableNames).toContain("files_seen");
    expect(tableNames).toContain("simulator_reservations");
    expect(tableNames).toContain("jobs");
    expect(tableNames).toContain("job_runs");
    expect(tableNames).toContain("browser_extension_pairings");
    expect(tableNames).toContain("browser_extension_tokens");
    expect(tableNames).toContain("browser_feedback_submissions");
    expect(tableNames).toContain("pgmigrations");
  });

  it("should be idempotent (run twice without error)", async () => {
    // First run already happened above; run again
    await expect(runTestMigrations()).resolves.not.toThrow();
  });

  it("accepts databases that ran launch guidance cleanup under its old name", async () => {
    await runTestMigrations();
    const renamedBack = await pool.query(
      `UPDATE pgmigrations
       SET name = '0010_remove_launch_guidance_setting'
       WHERE name = '0011_remove_launch_guidance_setting'`
    );
    expect(renamedBack.rowCount).toBe(1);
    await expect(runTestMigrations()).resolves.not.toThrow();
    const migrations = await pool.query<{ name: string }>(
      `SELECT name FROM pgmigrations WHERE name LIKE '%launch_guidance_setting'`
    );
    expect(migrations.rows.map((row) => row.name)).toEqual([
      "0011_remove_launch_guidance_setting",
    ]);
  });

  it("should have all expected columns on agents", async () => {
    const cols = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'agents' ORDER BY ordinal_position`
    );
    const colNames = cols.rows.map(
      (r: { column_name: string }) => r.column_name
    );

    const expected = [
      "id",
      "name",
      "type",
      "status",
      "cwd",
      "simulator_udid",
      "files_dir",
      "agent_args",
      "full_access",
      "last_error",
      "created_at",
      "updated_at",
      "git_context",
      "git_context_stale",
      "git_context_updated_at",
      "worktree_path",
      "worktree_branch",
      "setup_phase",
      "deleted_at",
      "persona",
      "parent_agent_id",
      "persona_context",
      "archive_phase",
      "archive_cleanup_mode",
    ];

    for (const col of expected) {
      expect(colNames).toContain(col);
    }
    for (const col of [
      "latest_event_type",
      "latest_event_message",
      "latest_event_metadata",
      "latest_event_updated_at",
    ]) {
      expect(colNames).not.toContain(col);
    }
  });

  it("removes the obsolete agent event history", async () => {
    const table = await pool.query(
      "SELECT to_regclass('public.agent_events') AS name"
    );
    expect(table.rows[0]?.name).toBeNull();
  });

  it("should have ON DELETE CASCADE for files foreign keys", async () => {
    // Insert a test agent, then a file, then delete the agent — files should cascade
    await pool.query(
      `INSERT INTO agents (id, name, status, cwd) VALUES ('test-cascade', 'Cascade Test', 'stopped', '/tmp')`
    );
    await pool.query(
      `INSERT INTO files (agent_id, file_name, source, size_bytes, mime_type) VALUES ('test-cascade', 'test.png', 'screenshot', 1024, 'image/png')`
    );
    await pool.query(
      `INSERT INTO files_seen (agent_id, file_key) VALUES ('test-cascade', 'test.png')`
    );

    // Delete the agent
    await pool.query(`DELETE FROM agents WHERE id = 'test-cascade'`);

    // Child rows should be gone
    const remaining = await pool.query(
      `SELECT * FROM files WHERE agent_id = 'test-cascade'`
    );
    const seen = await pool.query(
      `SELECT * FROM files_seen WHERE agent_id = 'test-cascade'`
    );
    expect(remaining.rowCount).toBe(0);
    expect(seen.rowCount).toBe(0);
  });

  it("should index block attachments for containment lookups", async () => {
    // jsonb_path_ops because `@>` is the only operator used against it.
    const index = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'blocks'
          AND indexname = 'blocks_attachments_gin'`
    );
    expect(index.rowCount).toBe(1);
    expect(index.rows[0].indexdef).toContain("USING gin");
    expect(index.rows[0].indexdef).toContain("jsonb_path_ops");
  });

  it("should have unique, sequential numeric prefixes", () => {
    const files = readdirSync(migrationsDir)
      .filter((f) => /^\d+_.+\.sql$/.test(f))
      .sort();

    expect(files.length).toBeGreaterThan(0);

    const prefixes = files.map((f) => {
      const match = f.match(/^(\d+)_/);
      return Number(match![1]);
    });

    // Check for duplicate prefixes
    const seen = new Map<number, string>();
    for (const file of files) {
      const prefix = Number(file.match(/^(\d+)_/)![1]);
      if (seen.has(prefix)) {
        throw new Error(
          `Duplicate migration prefix ${prefix}: "${seen.get(prefix)}" and "${file}"`
        );
      }
      seen.set(prefix, file);
    }

    // Check sequential with no gaps (should be 1, 2, 3, …)
    const sorted = [...prefixes].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++) {
      const expected = i + 1;
      if (sorted[i] !== expected) {
        throw new Error(
          `Migration prefix gap: expected ${String(expected).padStart(4, "0")} but next is ${String(sorted[i]).padStart(4, "0")}`
        );
      }
    }
  });

  it("should track migrations in pgmigrations table", async () => {
    const result = await pool.query(
      `SELECT name FROM pgmigrations ORDER BY run_on`
    );
    const names = result.rows.map((r: { name: string }) => r.name);
    expect(names).toContain("0001_baseline");
  });
});
