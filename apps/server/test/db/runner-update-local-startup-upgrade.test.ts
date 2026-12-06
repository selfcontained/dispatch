import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { Pool } from "pg";
import type { RunnerSnapshotsService } from "@dispatch/runner-host";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setupTestDb, teardownTestDb, getTestDatabaseUrl } from "./setup.js";

let close: (() => Promise<void>) | undefined;
let root: string | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
  await teardownTestDb();
});

it("imports main-era live rows only after the opaque runner identity has migrated", async () => {
  const pool = await setupTestDb();
  root = mkdtempSync(join(tmpdir(), "dispatch-startup-upgrade-"));
  vi.stubEnv("DATABASE_URL", getTestDatabaseUrl());
  vi.stubEnv("DISPATCH_AGENT_RUNTIME", "inert");
  vi.stubEnv("DISPATCH_AGENT_STATE_ROOT", root);
  vi.stubEnv("DISPATCH_STATE_DIR", root);
  vi.stubEnv("DISPATCH_FILES_ROOT", join(root, "files"));
  vi.stubEnv("DISPATCH_PORT", "0");
  vi.stubEnv("DISPATCH_HOST", "127.0.0.1");
  const migration = await import("../../src/db/migrate.js");
  const { migrationFiles } =
    await import("../../src/generated/runtime-assets.js");
  // origin/main ends at 0052. Build that schema rather than pre-applying
  // this branch's DDL, then leave a live agent from the older build in it.
  await migration.runMigrations({
    databaseUrl: getTestDatabaseUrl(),
    count: migrationFiles.filter((m) => m.name.slice(0, 4) <= "0052").length,
  });
  await pool.query(
    "INSERT INTO agents (id, name, status, cwd) VALUES ('legacy-live', 'Legacy', 'running', $1)",
    [root]
  );
  await expect(
    pool.query("SELECT runner_id FROM agents")
  ).rejects.toMatchObject({ code: "42703" });
  const publicHost = await import("@dispatch/runner-host");
  let migrated = false;
  const databaseReadyTimes: boolean[] = [];
  const stopTimes: boolean[] = [];
  const { AgentManager } = await import("../helpers/agent-manager.js");
  vi.spyOn(AgentManager.prototype, "retryStopsOnReconnect").mockImplementation(
    () => {
      stopTimes.push(migrated);
    }
  );
  const requested = Promise.withResolvers<void>();
  const healthy = Promise.withResolvers<void>();
  const compose = publicHost.createRunnerDirectory;
  let lifecycle: ReturnType<typeof compose>["lifecycle"];
  let snapshots: RunnerSnapshotsService;
  let appPool: Pool;
  let defaultRunnerId: () => string;
  vi.spyOn(publicHost, "createRunnerDirectory").mockImplementation((ports) => {
    if (!ports.lifecycle) {
      const directory = compose(ports);
      if (ports.snapshots) {
        snapshots = directory.snapshots!;
        defaultRunnerId = directory.defaultRunnerId;
        appPool = ports.snapshots.pool as Pool;
      }
      return directory;
    }
    const databaseReady = ports.lifecycle.databaseReady;
    const directory = compose({
      ...ports,
      lifecycle: {
        ...ports.lifecycle,
        databaseReady: async () => {
          requested.resolve();
          await databaseReady();
          databaseReadyTimes.push(migrated);
        },
      },
    });
    lifecycle = directory.lifecycle;
    const start = directory.lifecycle!.start.bind(directory.lifecycle!);
    directory.lifecycle!.start = (input) =>
      start({
        ...input,
        onReady: () => {
          input.onReady();
          healthy.resolve();
        },
      });
    return directory;
  });
  const migrate = migration.runMigrations;
  vi.spyOn(migration, "runMigrations").mockImplementation(async (...args) => {
    expect(databaseReadyTimes).toEqual([]);
    expect(stopTimes).toEqual([]);
    await migrate(...args);
    migrated = true;
  });
  const server = await import("../../src/server.js");
  close = server.closeApp;

  const configuration = join(root, "public-runner.json");
  const { embeddedBuild } = await import("../../src/agents/build-identity.js");
  writeFileSync(
    configuration,
    JSON.stringify({
      env: {
        HOME: root,
        // Workspace import needs system tools, not ambient engine CLIs whose
        // version probes can outlive the runner and write into this HOME.
        PATH: "/usr/bin:/bin",
        CODEX_HOME: join(root, ".codex"),
      },
      build: embeddedBuild,
    }),
    { mode: 0o600 }
  );
  await server.initializeApp({
    reconcileState: false,
    superviseRunners: {
      command: [
        process.env.BUN_BINARY ??
          execFileSync("/usr/bin/which", ["bun"], { encoding: "utf8" }).trim(),
        fileURLToPath(
          new URL("../fixtures/public-runner-entry.ts", import.meta.url)
        ),
        configuration,
        "local-runner",
      ],
    },
  });
  await expect
    .poll(
      async () => {
        try {
          return await lifecycle!.connection()!.call("workspace.describe", {
            session: sessionFromWire("legacy-live"),
          });
        } catch {
          return null;
        }
      },
      { timeout: 5000 }
    )
    .toMatchObject({ path: root });
  // The public session observation proves the migrated row was imported.
  await healthy.promise;
  expect(databaseReadyTimes).toEqual([true, true]);
  expect(stopTimes).toEqual([true]);

  // Reproduce the pg-pool race without depending on host speed: a report
  // arriving at pool.end queues its checkout for nextTick. Ending the pool
  // first abandons that checkout, so the later snapshot flush never settles.
  await snapshots!.flush();
  const end = appPool!.end.bind(appPool!);
  let pendingAtEnd: number | undefined;
  vi.spyOn(appPool!, "end").mockImplementation(async () => {
    snapshots!.set(defaultRunnerId!(), "health", { closing: true });
    await Promise.resolve();
    pendingAtEnd = appPool!.waitingCount;
    await end();
  });
  await close();
  close = undefined;
  expect(pendingAtEnd).toBe(0);
});
