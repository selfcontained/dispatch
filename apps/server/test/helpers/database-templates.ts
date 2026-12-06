import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import type { TestProject } from "vitest/node";

export type DatabaseTemplates = { current: string; pre0074: string };
declare module "vitest" {
  export interface ProvidedContext {
    dispatchDatabaseTemplates:
      | { mode: "snapshot"; databases: DatabaseTemplates }
      | { mode: "fresh" }
      | undefined;
  }
}

export function templateIdentifier(name: string): string {
  if (!/^dispatch_test_template_[a-f0-9]{32}_(?:current|pre0074)$/.test(name))
    throw new Error("Invalid test database template name");
  return `"${name}"`;
}
export function databaseUrl(adminUrl: string, name: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/** One migration sequence per invocation: snapshot 0073, then apply 0074+ once. */
export default async function setup(project: TestProject) {
  // Watch reruns may change migration inputs; preserve their fresh-schema path.
  if (project.config.watch) {
    project.provide("dispatchDatabaseTemplates", { mode: "fresh" });
    return;
  }
  const adminUrl = process.env.TEST_DATABASE_URL;
  // Pure Vitest invocations need no database; DB helpers require the wrapper URL.
  if (!adminUrl) return;
  const prefix = `dispatch_test_template_${randomUUID().replaceAll("-", "")}`;
  const templates: DatabaseTemplates = {
    current: `${prefix}_current`,
    pre0074: `${prefix}_pre0074`,
  };
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  admin.on("error", () => {});
  const close = async () => {
    try {
      for (const name of [templates.current, templates.pre0074])
        await admin.query(
          `DROP DATABASE IF EXISTS ${templateIdentifier(name)}`
        );
    } finally {
      await admin.end();
    }
  };
  try {
    const { runMigrations } = await import("../../src/db/migrate.js");
    const { migrationFiles } =
      await import("../../src/generated/runtime-assets.js");
    await admin.query(
      `CREATE DATABASE ${templateIdentifier(templates.pre0074)}`
    );
    await runMigrations({
      databaseUrl: databaseUrl(adminUrl, templates.pre0074),
      count: migrationFiles.filter((file) => file.name < "0074").length,
    });
    await admin.query(
      `CREATE DATABASE ${templateIdentifier(templates.current)} TEMPLATE ${templateIdentifier(templates.pre0074)}`
    );
    await runMigrations(databaseUrl(adminUrl, templates.current));
    // Worker suites can clone these snapshots, never connect to or mutate them.
    for (const name of Object.values(templates))
      await admin.query(
        `ALTER DATABASE ${templateIdentifier(name)} ALLOW_CONNECTIONS false`
      );
    project.provide("dispatchDatabaseTemplates", {
      mode: "snapshot",
      databases: templates,
    });
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
