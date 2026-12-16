import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runTestMigrations, setupTestDb, teardownTestDb } from "./db/setup.js";

let pool: Pool;

beforeAll(async () => {
  pool = await setupTestDb({ schema: "empty" });
  await runTestMigrations();
});

afterAll(async () => {
  await teardownTestDb();
});

async function reactionUniqueness(): Promise<{
  constraints: string[];
  index: string | null;
}> {
  const constraints = await pool.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint
      WHERE conrelid = 'block_reactions'::regclass AND contype = 'u'`
  );
  const index = await pool.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes
      WHERE tablename = 'block_reactions' AND indexname = 'block_reactions_unique_idx'`
  );
  return {
    constraints: constraints.rows.map((row) => row.conname),
    index: index.rows[0]?.indexdef ?? null,
  };
}

describe("block_reactions uniqueness migration", () => {
  it("builds the COALESCE unique index on a fresh database", async () => {
    const state = await reactionUniqueness();
    expect(state.constraints).toEqual([]);
    expect(state.index).toContain("COALESCE(author_agent_id, ''::text)");
  });

  it("replaces the NULLS NOT DISTINCT constraint left by the old baseline", async (ctx) => {
    const version = await pool.query<{ num: number }>(
      "SELECT current_setting('server_version_num')::int AS num"
    );
    // The old baseline's syntax is what PG 14 rejects, so it can't be recreated there.
    if (version.rows[0]!.num < 150000) ctx.skip();

    await pool.query(`DROP INDEX block_reactions_unique_idx`);
    await pool.query(
      `ALTER TABLE block_reactions
         ADD UNIQUE NULLS NOT DISTINCT (block_id, author_kind, author_agent_id, emoji)`
    );
    // Remove the later migration too: the runner rejects replaying an older
    // migration beneath an already-applied successor.
    await dropTasks();
    await pool.query("ALTER TABLE agents DROP COLUMN project_id");
    await pool.query("ALTER TABLE templates DROP COLUMN project_id");
    await pool.query("DROP TABLE projects");
    await pool.query("ALTER TABLE templates DROP COLUMN persona");
    await pool.query("ALTER TABLE jobs DROP COLUMN persona");
    await pool.query("DROP TABLE block_delivery_context");
    await pool.query("DROP TABLE scheduled_messages");
    await pool.query(
      `DELETE FROM pgmigrations WHERE name IN ('0016_block_reactions_pg14_unique', '0017_scheduled_messages', '0018_message_context', '0019_launch_personas', '0020_persona_agent_roles', '0021_projects', '0022_project_icons')`
    );

    await runTestMigrations();

    const state = await reactionUniqueness();
    expect(state.constraints).toEqual([]);
    expect(state.index).toContain("COALESCE(author_agent_id, ''::text)");
  });
});

/** Rewinds task migrations, which depend on projects and agents, so older eras can replay. */
async function dropTasks(): Promise<void> {
  await pool.query("DROP TABLE IF EXISTS preview_port_quarantine");
  await pool.query("DROP TABLE IF EXISTS previews");
  await pool.query("DELETE FROM pgmigrations WHERE name = '0078_previews'");
  await pool.query("ALTER TABLE agents DROP COLUMN IF EXISTS speed");
  await pool.query("DELETE FROM pgmigrations WHERE name = '0077_agent_speed'");
  await pool.query("DROP TABLE IF EXISTS pending_archive_cleanups");
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0076_pending_archive_cleanups'"
  );
  // runner_authority itself is dropped with 0058 below; 0075 replays after it.
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0075_runner_authority_keys_on_disk'"
  );
  await pool.query("DROP TABLE IF EXISTS runner_selection");
  await pool.query(
    "DROP FUNCTION IF EXISTS preserve_runner_built_in() CASCADE"
  );
  await pool.query(
    "DROP FUNCTION IF EXISTS fill_legacy_job_run_location() CASCADE"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0074_runner_identity'"
  );
  await pool.query(
    "ALTER TABLE agents DROP COLUMN requested_model, DROP COLUMN requested_effort"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0056_agent_requested_settings'"
  );
  await pool.query("DROP TABLE IF EXISTS runner_snapshots");
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0073_runner_snapshots'"
  );
  await pool.query("DROP TABLE IF EXISTS pending_agent_stops");
  await pool.query("ALTER TABLE agents DROP COLUMN IF EXISTS host_launch_id");
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0072_pending_agent_stops'"
  );
  await pool.query(
    "ALTER TABLE agents DROP COLUMN IF EXISTS runner_preparation"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0071_runner_preparation'"
  );
  await pool.query(
    "DROP FUNCTION IF EXISTS invalidate_legacy_saved_location() CASCADE"
  );
  await pool.query("DROP INDEX IF EXISTS projects_repository_key");
  await pool.query(
    "ALTER TABLE projects DROP COLUMN IF EXISTS repository, DROP COLUMN IF EXISTS extra_roots, ALTER COLUMN repo_root SET NOT NULL"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0070_project_repositories'"
  );
  for (const table of ["templates", "jobs", "job_runs"])
    await pool.query(`ALTER TABLE ${table} DROP COLUMN IF EXISTS location`);
  await pool.query(
    "ALTER TABLE templates ADD CONSTRAINT templates_directory_name_key UNIQUE (directory, name)"
  );
  await pool.query(
    "CREATE UNIQUE INDEX jobs_directory_name_key ON jobs (directory, name)"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0069_saved_launch_locations'"
  );
  await pool.query(
    "ALTER TABLE agents DROP COLUMN IF EXISTS runner_resume_attempt_id, DROP COLUMN IF EXISTS runner_id"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name IN ('0066_runner_resume_attempt', '0067_runner_update_policy', '0068_agent_runner_id')"
  );
  await pool.query(
    "ALTER TABLE agents DROP COLUMN IF EXISTS archive_checkout_state"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0064_archive_checkout_state'"
  );
  await pool.query(
    "ALTER TABLE agents DROP COLUMN IF EXISTS runner_worktree_owner"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0062_runner_worktree_owner'"
  );
  await pool.query(
    "ALTER TABLE agents DROP COLUMN IF EXISTS runner_repository, DROP COLUMN IF EXISTS runner_cleanup_pending"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0061_managed_runner_sessions'"
  );
  await pool.query(
    "ALTER TABLE agents DROP COLUMN IF EXISTS host_pending_event"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0057_remote_host_event'"
  );
  await pool.query(
    "DROP TABLE IF EXISTS runner_connect_requests, runner_registrations, runner_authority"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name IN ('0058_runner_registrations', '0059_runner_connect_requests', '0060_runner_health', '0065_clear_revoked_runners')"
  );
  // Replays cleanly: it only re-states the blocks kind constraint.
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0055_secret_blocks'"
  );
  await pool.query(
    "DROP INDEX IF EXISTS blocks_review_target_idx, agents_live_idx"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0054_review_summary_live_indexes'"
  );
  await pool.query(
    "ALTER TABLE agents DROP COLUMN name_revision, DROP COLUMN naming_requested"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0052_agent_name_revision'"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0051_attention_stream_events'"
  );
  await pool.query(
    "ALTER TABLE IF EXISTS question_notifications DROP COLUMN IF EXISTS immediate, DROP COLUMN IF EXISTS thread_ts"
  );
  await pool.query(
    "ALTER TABLE IF EXISTS slack_messages DROP COLUMN IF EXISTS thread_ts"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0050_question_notifications_immediate'"
  );
  await pool.query(
    "ALTER TABLE IF EXISTS tasks DROP COLUMN IF EXISTS launch_agent_type, DROP COLUMN IF EXISTS launch_model"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0049_task_launch_runtime'"
  );
  await pool.query(
    "DROP TABLE IF EXISTS slack_thread_replies, slack_thread_reply_sends"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0048_slack_thread_replies'"
  );
  await pool.query("DROP TABLE IF EXISTS usage_watches");
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0047_usage_watches'"
  );
  await pool.query(
    "DROP TABLE IF EXISTS slack_messages, slack_answerers, slack_link_claims, slack_inbound"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0046_slack_answers'"
  );
  await pool.query("DROP TABLE IF EXISTS question_notifications");
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0045_question_notifications'"
  );
  await pool.query(
    "DROP TABLE IF EXISTS merge_risk_explanations, merge_risk_evidence_snapshots"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0044_risk_explanations'"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0043_visualization_groups'"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0042_visualization_blocks'"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0063_merge_risk_evidence_scope'"
  );
  await pool.query(
    "DROP TABLE IF EXISTS merge_risk_decision_records, merge_risk_decision_daily"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0041_merge_risk_decisions'"
  );
  await pool.query(
    "DROP TABLE IF EXISTS steering_decision_records, steering_decision_daily"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0040_steering_decisions'"
  );
  await pool.query("DROP SEQUENCE IF EXISTS routing_shadow_synthetic_ids");
  await pool.query(
    "DROP TABLE IF EXISTS routing_shadow_records, routing_shadow_daily"
  );
  await pool.query(
    "ALTER TABLE agent_stream_events DROP COLUMN IF EXISTS routing_shadow_observed"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0039_routing_shadow'"
  );
  await pool.query("ALTER TABLE agents DROP COLUMN IF EXISTS effort");
  await pool.query("ALTER TABLE templates DROP COLUMN IF EXISTS effort");
  await pool.query("ALTER TABLE jobs DROP COLUMN IF EXISTS effort");
  await pool.query(
    "DELETE FROM pgmigrations WHERE name IN ('0036_launch_effort', '0037_engine_effort_values', '0038_system_block_author')"
  );
  await pool.query("DROP TABLE IF EXISTS agent_pr_dismissals");
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0035_agent_pr_dismissals'"
  );
  await pool.query("DROP TABLE IF EXISTS message_shares");
  await pool.query(
    "DELETE FROM pgmigrations WHERE name = '0029_message_shares'"
  );
  await pool.query("DROP TRIGGER IF EXISTS task_watch_block_insert ON blocks");
  await pool.query(
    "DROP FUNCTION IF EXISTS task_watch_enqueue(text, text, text)"
  );
  await pool.query(
    "DROP TABLE IF EXISTS task_goal_requests, task_goals, task_label_assignments, task_labels, task_watch_items, task_board_watches, task_watches, task_attachments, task_events, task_agents, tasks, task_columns"
  );
  await pool.query(
    "DELETE FROM pgmigrations WHERE name IN ('0023_tasks', '0024_task_attachments', '0025_task_archive', '0026_task_watches', '0027_task_blocks', '0028_task_column_capacity', '0030_task_board_watches', '0031_task_launch_templates', '0032_task_labels', '0033_task_label_custom_colors', '0034_task_label_visibility', '0053_task_goals')"
  );
}

describe("Project upgrade ordering", () => {
  it("upgrades an existing persona-era database", async () => {
    await dropTasks();
    await pool.query("ALTER TABLE agents DROP COLUMN project_id");
    await pool.query("ALTER TABLE templates DROP COLUMN project_id");
    await pool.query("DROP TABLE projects");
    await pool.query(
      "DELETE FROM pgmigrations WHERE name IN ('0021_projects', '0022_project_icons')"
    );
    const released = await pool.query(
      "SELECT name FROM pgmigrations WHERE name IN ('0019_launch_personas', '0020_persona_agent_roles')"
    );
    expect(released.rows).toHaveLength(2);
    await runTestMigrations();
    await pool.query("SELECT project_id FROM agents LIMIT 0");
    await pool.query("SELECT icon_data, icon_mime FROM projects LIMIT 0");
    await pool.query("SELECT project_id FROM tasks LIMIT 0");
  });

  it("preserves preview projects while replaying at the new sequence", async () => {
    await pool.query(
      "INSERT INTO projects (id, name, repo_root, icon_data, icon_mime) VALUES ('preview', 'Preview', '/tmp/preview', 'logo'::bytea, 'image/svg+xml')"
    );
    await pool.query(
      "UPDATE pgmigrations SET name = CASE name WHEN '0021_projects' THEN '0019_projects' WHEN '0022_project_icons' THEN '0020_project_icons' ELSE name END"
    );
    await dropTasks();
    await pool.query(
      "DELETE FROM pgmigrations WHERE name IN ('0019_launch_personas', '0020_persona_agent_roles')"
    );
    await pool.query("ALTER TABLE templates DROP COLUMN persona");
    await pool.query("ALTER TABLE jobs DROP COLUMN persona");
    await runTestMigrations();
    const result = await pool.query(
      "SELECT name, icon_data FROM projects WHERE id='preview'"
    );
    expect(result.rows[0].name).toBe("Preview");
    expect(result.rows[0].icon_data.toString()).toBe("logo");
  });
});
