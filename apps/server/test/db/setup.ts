/** Isolated per-file databases, cloned from a per-invocation schema snapshot. */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { inject } from "vitest";
import {
  databaseUrl,
  templateIdentifier,
} from "../helpers/database-templates.js";

type Schema = "current" | "empty" | "pre0074";
let testDbName: string | undefined;
let adminPool: Pool | undefined;
let testPool: Pool | undefined;
let testDatabaseUrl: string | undefined;
let skipInitialMigration = false;

/** Migration/import tests request empty or a historical snapshot explicitly. */
export async function setupTestDb(
  options: { schema?: Schema } = {}
): Promise<Pool> {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl)
    throw new Error(
      "Database tests require the isolated server test runner (TEST_DATABASE_URL is missing)"
    );
  const schema = options.schema ?? "current";
  const context = inject("dispatchDatabaseTemplates");
  const templates =
    context?.mode === "snapshot" ? context.databases : undefined;
  const template = schema === "empty" ? undefined : templates?.[schema];
  testDbName = `dispatch_test_${randomUUID().replaceAll("-", "")}`;
  adminPool = new Pool({ connectionString: adminUrl, max: 2 });
  adminPool.on("error", () => {});
  try {
    await adminPool.query(
      `CREATE DATABASE "${testDbName}"${template ? ` TEMPLATE ${templateIdentifier(template)}` : ""}`
    );
    testDatabaseUrl = databaseUrl(adminUrl, testDbName);
    testPool = new Pool({ connectionString: testDatabaseUrl, max: 5 });
    testPool.on("error", () => {});
    skipInitialMigration = schema === "current" && template !== undefined;
    if (schema === "pre0074" && !template) {
      const { runMigrations } = await import("../../src/db/migrate.js");
      const { migrationFiles } =
        await import("../../src/generated/runtime-assets.js");
      await runMigrations({
        databaseUrl: testDatabaseUrl,
        count: migrationFiles.filter((file) => file.name < "0074").length,
      });
    }
    return testPool;
  } catch (error) {
    await teardownTestDb();
    throw error;
  }
}

export async function teardownTestDb(): Promise<void> {
  const pool = testPool,
    admin = adminPool,
    name = testDbName;
  testPool = undefined;
  adminPool = undefined;
  testDbName = undefined;
  testDatabaseUrl = undefined;
  skipInitialMigration = false;
  try {
    await pool?.end();
  } finally {
    if (admin) {
      try {
        if (name) {
          await admin.query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
            [name]
          );
          await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
        }
      } finally {
        await admin.end();
      }
    }
  }
}

/** A cloned schema is already current; repeated calls still test real migration replay. */
export async function runTestMigrations(): Promise<void> {
  const url = getTestDatabaseUrl();
  if (skipInitialMigration) skipInitialMigration = false;
  else {
    const { runMigrations } = await import("../../src/db/migrate.js");
    await runMigrations(url);
  }
  const { loadRunnerDirectory } =
    await import("../helpers/runner-host-public.js");
  const identityPool = new Pool({ connectionString: url, max: 1 });
  try {
    await loadRunnerDirectory(identityPool);
  } finally {
    await identityPool.end();
  }
}

export function getTestDatabaseUrl(): string {
  if (!testDatabaseUrl) throw new Error("Test database has not been created");
  return testDatabaseUrl;
}
