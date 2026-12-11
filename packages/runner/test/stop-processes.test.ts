import { afterEach, expect, it, vi } from "vitest";
import {
  stopSessionProcesses,
  STOP_GRACE_MS,
} from "../src/core/stop-processes.js";
const clock = vi.hoisted(() => ({ now: 0 }));
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => {
    clock.now += ms;
  },
}));
afterEach(() => vi.restoreAllMocks());

it("requests graceful termination immediately and escalates only after the grace period", async () => {
  clock.now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  let alive = true;
  const signals: Array<[string, number]> = [];
  await stopSessionProcesses(
    {
      alive: () => alive,
      terminate() {
        signals.push(["terminate", clock.now]);
      },
      kill() {
        signals.push(["kill", clock.now]);
        alive = false;
      },
    },
    false
  );
  expect(signals).toEqual([
    ["terminate", 0],
    ["kill", STOP_GRACE_MS],
  ]);
});

it("force stops immediately without a graceful signal or wait", async () => {
  clock.now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  let alive = true;
  const terminate = vi.fn();
  const kill = vi.fn(() => {
    alive = false;
  });
  await stopSessionProcesses({ alive: () => alive, terminate, kill }, true);
  expect(terminate).not.toHaveBeenCalled();
  expect(kill).toHaveBeenCalledOnce();
  expect(clock.now).toBe(0);
});

it("fails closed when a signalled host remains alive", async () => {
  clock.now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  await expect(
    stopSessionProcesses({ alive: () => true, terminate() {}, kill() {} }, true)
  ).rejects.toThrow("Agent host did not stop.");
  expect(clock.now).toBe(2000);
});
