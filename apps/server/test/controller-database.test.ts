import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { controllerDatabase } from "./helpers/controller-database.js";

it("finishes submitted SQL but abandons the dead controller before recovery", async () => {
  const submitted = Promise.withResolvers<unknown>();
  const query = vi.fn(() => submitted.promise);
  const controller = controllerDatabase({ query } as unknown as Pool);
  const projected = vi.fn();
  void controller.database.query("receive pending event").then(async () => {
    await controller.database.query("append old stream event");
    projected();
  });
  const stopped = vi.fn();
  const boundary = controller.kill().then(stopped);
  await Promise.resolve();
  expect(stopped).not.toHaveBeenCalled();
  submitted.resolve({ rows: [] });
  await boundary;
  // A fresh controller can recover the committed inbox event now; the old
  // controller must never append the same event alongside that recovery.
  await Promise.resolve();
  expect(query).toHaveBeenCalledTimes(1);
  expect(projected).not.toHaveBeenCalled();
  void controller.database.query("late timer write");
  expect(query).toHaveBeenCalledTimes(1);
});

it("preserves results and failures while the controller is alive", async () => {
  const result = { rows: [{ seq: 1 }] };
  const failure = new Error("query failed");
  const query = vi
    .fn()
    .mockResolvedValueOnce(result)
    .mockRejectedValueOnce(failure);
  const controller = controllerDatabase({ query } as unknown as Pool);
  await expect(controller.database.query("append")).resolves.toBe(result);
  await expect(controller.database.query("bad query")).rejects.toBe(failure);
  await controller.kill();
});
