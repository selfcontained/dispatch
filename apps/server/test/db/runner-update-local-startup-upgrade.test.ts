import "../setup-runner-identity.js";
import { mkdtempSync, rmSync } from "node:fs";
import type { Pool } from "pg";
import type { RunnerSnapshotsService } from "@dispatch/runner-host";
import { runnerIdFromWire } from "@dispatch/runner-protocol/contract";
import { fakeRunner } from "../helpers/fake-runner.js";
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

it("opens the runner database gate only after migrating legacy live rows", async () => {
  const pool = await setupTestDb({ schema: "empty" });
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
  const fake = fakeRunner({ now: () => 0 });
  fake.on("git.roots", async () => ({
    repositoryRoot: null,
    checkoutRoot: null,
  }));
  fake.on("git.context", async () => null);
  fake.on("git.origin", async () => ({ url: null }));
  let opening: Promise<void> | undefined;
  let publishReady: (() => void) | undefined;
  let connected = false;
  const legacyRows: Array<{
    id: string;
    runner_id: string;
    cwd: string;
    status: string;
  }> = [];
  const backfillModule =
    await import("../../src/projects/repository-backfill.js");
  const backfill = vi.spyOn(backfillModule, "backfillProjectRepositories");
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
    const directory = compose(ports);
    lifecycle = directory.lifecycle;
    const connection = {
      ...fake.session,
      describe: () => ({
        ...fake.runner.describe(),
        runnerId: runnerIdFromWire(directory.defaultRunnerId()),
      }),
    };
    lifecycle!.connection = () => (connected ? connection : undefined);
    lifecycle!.start = (input) => {
      expect(migrated).toBe(true);
      opening = (async () => {
        await ports.lifecycle!.databaseReady();
        databaseReadyTimes.push(migrated);
        const result = await ports.lifecycle!.pool.query<{
          id: string;
          runner_id: string;
          cwd: string;
          status: string;
        }>("SELECT id,runner_id,cwd,status FROM agents WHERE id='legacy-live'");
        legacyRows.push(...result.rows);
      })();
      publishReady = () => {
        connected = true;
        input.onReady();
      };
    };
    const stop = lifecycle!.stop.bind(lifecycle);
    lifecycle!.stop = async () => {
      connected = false;
      fake.close();
      await stop();
    };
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

  await server.initializeApp({
    reconcileState: false,
    superviseRunners: { command: ["scripted-runner"] },
  });
  expect(opening).toBeDefined();
  await opening;
  expect(databaseReadyTimes).toEqual([true]);
  expect(stopTimes).toEqual([]);
  expect(legacyRows).toEqual([
    {
      id: "legacy-live",
      runner_id: defaultRunnerId!(),
      cwd: root,
      status: "running",
    },
  ]);
  expect(defaultRunnerId!()).not.toBe("local");
  expect(
    (
      await pool.query(
        "SELECT id,built_in FROM runner_registrations WHERE id=$1",
        [defaultRunnerId!()]
      )
    ).rows
  ).toEqual([{ id: defaultRunnerId!(), built_in: true }]);
  expect(lifecycle!.connection()).toBeUndefined();
  publishReady!();
  expect(stopTimes).toEqual([true]);
  expect(backfill).toHaveBeenCalledOnce();
  await backfill.mock.results[0]!.value;
  // Native import query/filter/ownership proof remains in runner-conformance's
  // local-bindings-database test; this spec verifies the app's migration gate.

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
