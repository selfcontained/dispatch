import { expect, it, vi } from "vitest";
import { managerFixture } from "./helpers/agent-manager.js";
it("retries unreachable session cleanup without starving other revoked sessions", async () => {
  const clearDeliveryState = vi
    .fn()
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValue(undefined);
  const manager = managerFixture({
    pool: {
      query: async () => ({ rows: [{ id: "first" }, { id: "second" }] }),
    },
    directory: {
      managementList: async () => [{ id: "runner", status: "revoked" }],
    },
    runtime: { clearDeliveryState },
    logger: { debug: vi.fn() },
    retiredDeliverySessions: new Set<string>(),
  });
  await manager.retireRevokedDeliveryState();
  expect(clearDeliveryState.mock.calls).toEqual([["first"], ["second"]]);
  expect([...manager.retiredDeliverySessions]).toEqual(["second"]);
  await manager.retireRevokedDeliveryState();
  expect(clearDeliveryState.mock.calls).toEqual([
    ["first"],
    ["second"],
    ["first"],
  ]);
  expect(manager.retiredDeliverySessions.has("first")).toBe(true);
});
