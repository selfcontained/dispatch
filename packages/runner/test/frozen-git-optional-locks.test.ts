import { expect, it } from "vitest";
import { WriteFence } from "../src/local/fence.js";
it("disables Git optional index refresh while frozen and restores the process environment", async () => {
  const previous = process.env.GIT_OPTIONAL_LOCKS;
  delete process.env.GIT_OPTIONAL_LOCKS;
  const fence = new WriteFence(false);
  try {
    await fence.freeze();
    expect(process.env.GIT_OPTIONAL_LOCKS).toBe("0");
    fence.thaw();
    expect(process.env.GIT_OPTIONAL_LOCKS).toBeUndefined();
  } finally {
    fence.thaw();
    if (previous === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
    else process.env.GIT_OPTIONAL_LOCKS = previous;
  }
});
