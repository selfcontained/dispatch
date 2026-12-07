import { expect, it } from "vitest";
import { fixtureUpdates } from "./helpers/engine-update-coordinator.js";
it("stores runner-issued IDs and public snapshots without host process metadata", async () => {
  const f = fixtureUpdates();
  try {
    const started = await f.manager.start("claude", {});
    await f.fake.spawned;
    expect(started.id).toBe(f.fake.records[0]?.snapshot.operationId);
    f.fake.finish();
    await f.fake.done;
    expect((await f.manager.read()).claude).toMatchObject({
      status: "succeeded",
      retryBlocked: false,
    });
    expect(f.records.claude).not.toHaveProperty("childPid");
    expect(f.records.claude).not.toHaveProperty("ownerPid");
  } finally {
    f.close();
  }
});
it("blocks concurrent updates across engines", async () => {
  const f = fixtureUpdates();
  try {
    await f.manager.start("claude", {});
    await f.fake.spawned;
    await expect(f.manager.start("codex", {})).rejects.toThrow("running");
    expect(f.fake.commands).toHaveLength(1);
  } finally {
    f.close();
  }
});
