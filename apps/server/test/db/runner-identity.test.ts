import {
  RunnerRegistry,
  RunnerNameTaken,
} from "../../src/runners/registrations.js";
import { afterEach, expect, it } from "vitest";
import { RunnerIdentities } from "../../src/runners/identity.js";
import { runnerIdForPlacement } from "../../src/runners/placement.js";
import { runTestMigrations, setupTestDb, teardownTestDb } from "./setup.js";
afterEach(teardownTestDb);
it("keeps built-in identity separate from a moveable default and permits absent or disabled built-in", async () => {
  const pool = await setupTestDb();
  await runTestMigrations();
  const identities = new RunnerIdentities();
  await identities.load(pool);
  const builtin = identities.builtIn()!;
  expect(builtin.id).not.toBe("local");
  expect(runnerIdForPlacement(identities.defaultPlacement())).toBe(builtin.id);
  await pool.query(
    "INSERT INTO runner_registrations(id,name,endpoint_host) VALUES('rnr_ubu','ubu','host')"
  );
  await identities.selectDefault(pool, "rnr_ubu");
  expect(runnerIdForPlacement(identities.defaultPlacement())).toBe("rnr_ubu");
  await pool.query(
    "UPDATE runner_registrations SET enabled=false WHERE id=$1",
    [builtin.id]
  );
  await identities.load(pool);
  expect(identities.builtIn()).toMatchObject({
    id: builtin.id,
    enabled: false,
  });
  expect(runnerIdForPlacement(identities.defaultPlacement())).toBe("rnr_ubu");
  await pool.query("DELETE FROM runner_registrations WHERE id=$1", [
    builtin.id,
  ]);
  await identities.load(pool);
  expect(identities.builtIn()).toBeUndefined();
  expect(runnerIdForPlacement(identities.defaultPlacement())).toBe("rnr_ubu");
  await identities.selectDefault(pool, null);
  expect(() => identities.defaultPlacement()).toThrow(
    "No default runner is selected."
  );
});

it("never presents the built-in registration as an enrollment or certificate peer", async () => {
  const pool = await setupTestDb();
  await runTestMigrations();
  const identities = new RunnerIdentities();
  await identities.load(pool);
  const builtin = identities.builtIn()!;
  const registry = new RunnerRegistry(pool);
  expect(await registry.list()).toEqual([]);
  expect(await registry.active()).toEqual([]);
  expect(await registry.hasActive()).toBe(false);
  expect(await registry.rename(builtin.id, "Changed")).toBe(false);
  expect(await registry.reissue(builtin.id, "host")).toBeUndefined();
  expect(await registry.revoke(builtin.id)).toBeUndefined();
  expect(await registry.setAutomaticUpdates(builtin.id, false)).toBe(false);
  expect(await registry.clearRevoked([builtin.id])).toBe(0);
  await expect(registry.create("Local", "host")).rejects.toBeInstanceOf(
    RunnerNameTaken
  );
  const enrolled = await registry.create("ubu", "host");
  await expect(registry.rename(enrolled.id, "Local")).rejects.toBeInstanceOf(
    RunnerNameTaken
  );
  expect((await registry.list()).map((row) => row.name)).toEqual(["ubu"]);
  expect(await registry.hasActive()).toBe(true);
});
