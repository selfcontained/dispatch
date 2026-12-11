import { expect, it, vi } from "vitest";
import {
  EngineUpdateOperations,
  observeModelUpdates,
  fixtureUpdates,
} from "./helpers/engine-update-coordinator.js";
it("invalidates models once, after a newly observed runner success commits", async () => {
  const f = fixtureUpdates();
  try {
    const callback = vi.fn();
    const manager = new EngineUpdateOperations(
      observeModelUpdates(f.store, callback),
      f.options
    );
    await manager.start("codex", {});
    await f.fake.spawned;
    expect(callback).not.toHaveBeenCalled();
    f.fake.finish();
    await f.fake.done;
    await manager.read();
    await manager.read();
    expect(callback).toHaveBeenCalledExactlyOnceWith("codex");
  } finally {
    f.close();
  }
});

it("publishes changed operation state after commit and skips unchanged reads", async () => {
  const f = fixtureUpdates();
  try {
    let committed = false;
    const store = {
      exclusive: async <T>(work: Parameters<typeof f.store.exclusive>[0]) => {
        committed = false;
        const value = await f.store.exclusive(work);
        committed = true;
        return value as T;
      },
    };
    const changed = vi.fn(() => expect(committed).toBe(true));
    const observed = observeModelUpdates(store, vi.fn(), changed);
    await observed.exclusive(async () => {});
    expect(changed).not.toHaveBeenCalled();
    await observed.exclusive(async (records) => {
      Object.assign(records, { codex: { id: "fixture" } });
    });
    expect(changed).toHaveBeenCalledOnce();
    await observed.exclusive(async () => {});
    expect(changed).toHaveBeenCalledOnce();
  } finally {
    f.close();
  }
});
