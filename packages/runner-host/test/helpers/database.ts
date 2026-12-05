/** Isolated database for host-owned SQL behavior; never imports app migrations. */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { runnerIdentities } from "../../src/runners/identity.js";
let admin: Pool | undefined;
let pool: Pool | undefined;
let database: string | undefined;

export async function setupTestDb(): Promise<Pool> {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString)
    throw new Error("Host DB integration tests require TEST_DATABASE_URL");
  admin = new Pool({ connectionString, max: 2 });
  admin.on("error", () => {});
  database = `runner_host_test_${randomBytes(10).toString("hex")}`;
  await admin.query(`CREATE DATABASE "${database}"`);
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  pool = new Pool({ connectionString: url.href, max: 5 });
  pool.on("error", () => {});
  return pool;
}
export async function initializeHostSchema(): Promise<void> {
  if (!pool) throw new Error("Call setupTestDb first");
  await pool.query(
    await readFile(new URL("../fixtures/database.sql", import.meta.url), "utf8")
  );
  await runnerIdentities.load(pool);
}
export async function teardownTestDb(): Promise<void> {
  await pool?.end();
  if (admin && database) {
    await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()",
      [database]
    );
    await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
  }
  await admin?.end();
  pool = undefined;
  admin = undefined;
  database = undefined;
}
