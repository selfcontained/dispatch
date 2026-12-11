import { beforeAll, afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { setupTestDb, teardownTestDb, runTestMigrations } from "./db/setup.js";
import { enrolledRunnerSettings } from "./helpers/runner-host-public.js";
import {
  EngineUpdateOperations,
  engineOperationStore,
  observeModelUpdates,
  fixtureUpdates,
} from "./helpers/engine-update-coordinator.js";
let pool: Pool;
beforeAll(async () => {
  pool = await setupTestDb();
  await runTestMigrations();
});
afterAll(teardownTestDb);
beforeEach(async () => {
  await pool.query(
    "DELETE FROM settings WHERE key LIKE '%engine_update_operations%'"
  );
});
it("persists snapshots across server recreation and invalidates models once after commit", async () => {
  const callback = vi.fn(),
    store = observeModelUpdates(engineOperationStore(pool), callback),
    f = fixtureUpdates(store);
  try {
    const started = await f.manager.start("codex", {});
    await f.fake.spawned;
    const replacement = new EngineUpdateOperations(store, f.options);
    expect((await replacement.read()).codex?.id).toBe(started.id);
    f.fake.finish();
    await f.fake.done;
    await replacement.read();
    await replacement.read();
    expect(callback).toHaveBeenCalledExactlyOnceWith("codex");
    expect(f.fake.commands).toHaveLength(1);
    const saved = await pool.query(
      "SELECT value FROM settings WHERE key='engine_update_operations'"
    );
    expect(JSON.parse(saved.rows[0].value).codex.status).toBe("succeeded");
  } finally {
    f.close();
  }
});
it("isolates built-in and enrolled operation snapshots", async () => {
  const local = fixtureUpdates(engineOperationStore(pool)),
    remote = fixtureUpdates(
      engineOperationStore(pool, enrolledRunnerSettings("fixture"))
    );
  try {
    const a = await local.manager.start("claude", {}),
      b = await remote.manager.start("claude", {});
    await Promise.all([local.fake.spawned, remote.fake.spawned]);
    expect(a.id).not.toBe(b.id);
    expect((await local.manager.read()).claude?.id).toBe(a.id);
    expect((await remote.manager.read()).claude?.id).toBe(b.id);
  } finally {
    local.close();
    remote.close();
  }
});
it("rolls back a failed snapshot transaction", async () => {
  const store = engineOperationStore(pool);
  await expect(
    store.exclusive(async () => {
      throw new Error("fixture rollback");
    })
  ).rejects.toThrow("fixture rollback");
  expect(
    await store.exclusive(async (records) => Object.keys(records))
  ).toEqual([]);
});
