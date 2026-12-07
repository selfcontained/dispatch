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
