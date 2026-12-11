import { afterEach, expect, inject, it } from "vitest";
import { setupTestDb, teardownTestDb, runTestMigrations } from "./setup.js";

afterEach(teardownTestDb);

it("isolates current-schema databases without carrying mutations into another file", async () => {
  const context = inject("dispatchDatabaseTemplates");
  expect(context).toBeDefined();
  const templates =
    context?.mode === "snapshot" ? context.databases : undefined;
  if (templates) expect(templates.current).toMatch(/^dispatch_test_template_/);
  const first = await setupTestDb();
  await runTestMigrations();
  const identity = (
    await first.query("SELECT id FROM runner_registrations WHERE built_in")
  ).rows[0].id;
  expect(identity).toMatch(/^[a-f0-9-]{36}$/);
  await first.query(
    "INSERT INTO agents(id,name,cwd,status) VALUES ('clone-only','clone-only','/tmp','stopped')"
  );
  await teardownTestDb();
  const second = await setupTestDb();
  await runTestMigrations();
  expect(
    (await second.query("SELECT id FROM agents WHERE id='clone-only'")).rows
  ).toEqual([]);
  const secondIdentity = (
    await second.query("SELECT id FROM runner_registrations WHERE built_in")
  ).rows[0].id;
  if (templates) expect(secondIdentity).toBe(identity);
  else expect(secondIdentity).not.toBe(identity); // Watch/package fallback migrates fresh.
});

it("keeps an explicitly empty schema empty until the real migrations run", async () => {
  const pool = await setupTestDb({ schema: "empty" });
  expect(
    (await pool.query("SELECT to_regclass('public.agents') AS name")).rows[0]
      .name
  ).toBeNull();
  await runTestMigrations();
  expect(
    (await pool.query("SELECT to_regclass('public.agents') AS name")).rows[0]
      .name
  ).toBe("agents");
});

it("starts identity migration tests before 0074 without preapplying the identity change", async () => {
  const pool = await setupTestDb({ schema: "pre0074" });
  expect(
    (
      await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name='runner_registrations' AND column_name='built_in'"
      )
    ).rows
  ).toEqual([]);
  const migrations = (
    await pool.query("SELECT name FROM pgmigrations ORDER BY name")
  ).rows.map((row) => row.name);
  expect(migrations.at(-1)).toMatch(/^0073_/);
  expect(migrations.some((name) => name.startsWith("0074_"))).toBe(false);
});
