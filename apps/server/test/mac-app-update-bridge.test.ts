import { expect, it, vi } from "vitest";
import type { MacAppUpdateState } from "@dispatch/shared";
import { MacAppUpdateBridge } from "../src/mac-app-update-bridge.js";

const recovery: MacAppUpdateState = {
  version: "1.8.3",
  phase: "recovery",
  availableVersion: null,
  checkedAt: null,
  error: null,
  automatic: true,
  recoveryRetry: true,
};

it("only sends retry to a connected app advertising idle recovery", () => {
  const bridge = new MacAppUpdateBridge(vi.fn());
  expect(bridge.send("retry")).toBe(false);
  const write = vi.fn();
  bridge.attach({ write, end: vi.fn() });
  for (const state of [
    { ...recovery, recoveryRetry: undefined },
    { ...recovery, recoveryRetry: false },
    { ...recovery, phase: "idle" as const },
    { ...recovery, recoveryBusy: true },
  ]) {
    bridge.report(state);
    expect(bridge.send("retry")).toBe(false);
  }
  expect(write).not.toHaveBeenCalled();
  bridge.report(recovery);
  expect(bridge.send("retry")).toBe(true);
  expect(JSON.parse(String(write.mock.calls[0][0]).slice(6))).toMatchObject({
    type: "command",
    action: "retry",
    id: expect.any(String),
  });
});

it("forgets capabilities on replacement and disconnect", () => {
  const bridge = new MacAppUpdateBridge(vi.fn());
  bridge.attach({ write: vi.fn(), end: vi.fn() });
  bridge.report(recovery);
  const detach = bridge.attach({ write: vi.fn(), end: vi.fn() });
  expect(bridge.send("retry")).toBe(false);
  bridge.report(recovery);
  detach();
  expect(bridge.snapshot()).toEqual({ connected: false, state: null });
  expect(bridge.send("retry")).toBe(false);
});
