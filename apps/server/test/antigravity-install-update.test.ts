import { expect, it } from "vitest";
import { fixtureUpdates } from "./helpers/engine-update-coordinator.js";
it("records verified native install and subsequent update from runner snapshots", async () => {
  const f = fixtureUpdates();
  try {
    f.fake.setVersion(null);
    await f.manager.start("antigravity", {}, "install");
    await f.fake.spawned;
    f.fake.finish(0, "1.5.22");
    await f.fake.done;
    expect((await f.manager.read()).antigravity).toMatchObject({
      action: "install",
      status: "succeeded",
      message: "Install completed. Verified installed version 1.5.22.",
    });
    f.fake.resetSignals();
    await f.manager.start("antigravity", {}, "update");
    await f.fake.spawned;
    f.fake.finish(0, "1.5.23");
    await f.fake.done;
    expect((await f.manager.read()).antigravity).toMatchObject({
      action: "update",
      status: "succeeded",
      message: "Update completed. Verified installed version 1.5.23.",
    });
  } finally {
    f.close();
  }
});
