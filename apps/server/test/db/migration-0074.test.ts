import { afterEach, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.js";
import { migrationFiles } from "../../src/generated/runtime-assets.js";
import { getTestDatabaseUrl, setupTestDb, teardownTestDb } from "./setup.js";

afterEach(teardownTestDb);
const previousCount = migrationFiles.filter(
  (file) => file.name < "0074"
).length;

it("preserves staging identities, saved targets and counts and supports main rollback writes", async () => {
  const pool = await setupTestDb();
  await runMigrations({
    databaseUrl: getTestDatabaseUrl(),
    count: previousCount,
  });
  await pool.query(
    "INSERT INTO runner_registrations(id,name,endpoint_host) VALUES ('rnr_ubu','ubu','ubu')"
  );
  await pool.query(
    "INSERT INTO agents(id,name,status,cwd,runner_id) VALUES ('a','a','stopped','/a','local'),('b','b','running','/b','rnr_ubu')"
  );
  for (const table of ["templates", "jobs"]) {
    await pool.query(
      `INSERT INTO ${table}(id,name,directory,location) VALUES ('local','local','/a','{"runner":"local","path":"/a"}'),('legacy','legacy','/legacy',NULL),('remote','remote','','{"runner":"rnr_ubu","projectId":"p"}')`
    );
  }
  await pool.query(
    "INSERT INTO job_runs(id,job_id,status,config,location) VALUES ('local','local','completed','{\"directory\":\"/a\"}','{\"runner\":\"local\",\"path\":\"/a\"}'),('legacy','legacy','completed','{\"directory\":\"/legacy\"}',NULL),('remote','remote','completed','{}','{\"runner\":\"rnr_ubu\",\"projectId\":\"p\"}')"
  );
  await pool.query(
    "INSERT INTO pending_agent_stops(agent_id,runner_id,force) VALUES ('a',NULL,false),('b','rnr_ubu',false)"
  );
  await pool.query(
    "INSERT INTO runner_snapshots(runner_id,kind,value) VALUES ('local','health','{}'),('rnr_ubu','health','{}')"
  );
  await pool.query(
    "INSERT INTO projects(id,name,repo_root,color) VALUES ('migration-project','Migration','/a','#336699')"
  );
  for (const [id, location] of [
    ["local", { runner: "local", path: "/a" }],
    ["legacy", { path: "/legacy" }],
    ["remote", { runner: "rnr_ubu" }],
    ["inherited", undefined],
  ] as const) {
    await pool.query(
      "INSERT INTO task_columns(id,project_id,key,name,position,trigger) VALUES ($1,'migration-project',$1,$1,0,$2)",
      [id, { templateId: "local", ...(location && { location }) }]
    );
  }
  for (const table of ["templates", "jobs"]) {
    await pool.query(
      `INSERT INTO ${table}(id,name,directory,location) VALUES ('json-null','json-null','/json-null','null'::jsonb)`
    );
  }
  await pool.query(
    `INSERT INTO job_runs(id,job_id,status,config,location) VALUES ('json-null','json-null','completed','{"directory":"/json-null"}','null'::jsonb)`
  );
  const tables = [
    "agents",
    "task_columns",
    "templates",
    "jobs",
    "job_runs",
    "pending_agent_stops",
    "runner_snapshots",
  ];
  const counts = () =>
    Promise.all(
      tables.map(
        async (table) =>
          (await pool.query(`SELECT count(*)::int AS count FROM ${table}`))
            .rows[0].count
      )
    );
  const before = await counts();
  await runMigrations(getTestDatabaseUrl());
  expect(await counts()).toEqual(before);
  const identity = (
    await pool.query(
      "SELECT id,endpoint_host FROM runner_registrations WHERE built_in"
    )
  ).rows[0];
  expect(identity.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(identity.endpoint_host).toBeNull();
  expect(
    (await pool.query("SELECT runner_id FROM agents ORDER BY id")).rows
  ).toEqual([{ runner_id: identity.id }, { runner_id: "rnr_ubu" }]);
  expect(
    (
      await pool.query(
        "SELECT runner_id FROM pending_agent_stops ORDER BY agent_id"
      )
    ).rows
  ).toEqual([{ runner_id: identity.id }, { runner_id: "rnr_ubu" }]);
  expect(
    (
      await pool.query(
        "SELECT runner_id FROM runner_snapshots ORDER BY runner_id"
      )
    ).rows
      .map((row) => row.runner_id)
      .sort()
  ).toEqual([identity.id, "rnr_ubu"].sort());
  for (const table of ["templates", "jobs", "job_runs"]) {
    expect(
      (await pool.query(`SELECT location FROM ${table} ORDER BY id`)).rows
    ).toEqual([
      { location: { runner: identity.id, path: "/json-null" } },
      { location: { runner: identity.id, path: "/legacy" } },
      { location: { runner: identity.id, path: "/a" } },
      { location: { runner: "rnr_ubu", projectId: "p" } },
    ]);
  }
  expect(
    (
      await pool.query(
        "SELECT id,trigger->'location' AS location FROM task_columns ORDER BY id"
      )
    ).rows
  ).toEqual([
    { id: "inherited", location: null },
    { id: "legacy", location: { runner: identity.id, path: "/legacy" } },
    { id: "local", location: { runner: identity.id, path: "/a" } },
    { id: "remote", location: { runner: "rnr_ubu" } },
  ]);
  await expect(
    pool.query("UPDATE runner_registrations SET built_in=false WHERE id=$1", [
      identity.id,
    ])
  ).rejects.toThrow("immutable");
  await expect(
    pool.query(
      "INSERT INTO runner_registrations(id,name,built_in) VALUES ('another','Another',true)"
    )
  ).rejects.toMatchObject({ code: "23505" });
  await pool.query(
    "UPDATE runner_selection SET default_runner_id='rnr_ubu' WHERE id=1"
  );
  await pool.query(
    "INSERT INTO agents(id,name,status,cwd) VALUES ('rollback','rollback','stopped','/old')"
  );
  expect(
    (await pool.query("SELECT runner_id FROM agents WHERE id='rollback'"))
      .rows[0].runner_id
  ).toBe(identity.id);
  for (const table of ["templates", "jobs"]) {
    await pool.query(
      `UPDATE ${table} SET directory='/moved' WHERE id='legacy'`
    );
    await pool.query(
      `INSERT INTO ${table}(id,name,directory) VALUES ('rollback','rollback','/old')`
    );
    expect(
      (await pool.query(`SELECT location FROM ${table} WHERE id='legacy'`))
        .rows[0].location
    ).toEqual({ runner: identity.id, path: "/moved" });
    expect(
      (await pool.query(`SELECT location FROM ${table} WHERE id='rollback'`))
        .rows[0].location
    ).toEqual({ runner: identity.id, path: "/old" });
  }
});

it("installs on a fresh DB and fails atomically with a named active Local conflict", async () => {
  const pool = await setupTestDb();
  await runMigrations({
    databaseUrl: getTestDatabaseUrl(),
    count: previousCount,
  });
  await pool.query(
    "INSERT INTO runner_registrations(id,name,endpoint_host) VALUES ('rnr_conflict','Local','host')"
  );
  await expect(runMigrations(getTestDatabaseUrl())).rejects.toThrow(
    /rnr_conflict/
  );
  expect(
    (
      await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name='runner_registrations' AND column_name='built_in'"
      )
    ).rows
  ).toEqual([]);
  await pool.query("DELETE FROM runner_registrations WHERE id='rnr_conflict'");
  await runMigrations(getTestDatabaseUrl());
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM runner_registrations WHERE built_in"
      )
    ).rows[0].n
  ).toBe(1);
});
