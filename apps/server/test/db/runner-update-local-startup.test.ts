import "../setup-runner-identity.js";
import { mkdtempSync, rmSync } from "node:fs";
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

it("starts the child after identity migration without awaiting its readiness", async () => {
  await setupTestDb({ schema: "empty" });
  root = mkdtempSync(join(tmpdir(), "dispatch-startup-"));
  vi.stubEnv("DATABASE_URL", getTestDatabaseUrl());
  vi.stubEnv("DISPATCH_AGENT_RUNTIME", "inert");
  vi.stubEnv("DISPATCH_AGENT_STATE_ROOT", root);
  vi.stubEnv("DISPATCH_STATE_DIR", root);
  vi.stubEnv("DISPATCH_FILES_ROOT", join(root, "files"));
  vi.stubEnv("DISPATCH_PORT", "0");
  vi.stubEnv("DISPATCH_HOST", "127.0.0.1");
  const publicHost = await import("@dispatch/runner-host");
  const compose = publicHost.createRunnerDirectory;
  let migrated = false;
  const start = vi.fn();
  vi.spyOn(publicHost, "createRunnerDirectory").mockImplementation((ports) => {
    const directory = compose(ports);
    if (directory.lifecycle)
      directory.lifecycle.start = start.mockImplementation(() => {
        expect(migrated).toBe(true);
      });
    return directory;
  });
  const migration = await import("../../src/db/migrate.js");
  const migrate = migration.runMigrations;
  vi.spyOn(migration, "runMigrations").mockImplementation(async (...args) => {
    expect(start).not.toHaveBeenCalled();
    await migrate(...args);
    migrated = true;
  });
  const server = await import("../../src/server.js");
  close = server.closeApp;
  await server.initializeApp({
    reconcileState: false,
    // The lifecycle never publishes readiness; initialization must still finish.
    superviseRunners: { command: ["scripted-runner"] },
  });
  expect(start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      command: ["scripted-runner"],
      frozen: false,
      onReady: expect.any(Function),
    })
  );
});
