import { afterEach, expect, it, vi } from "vitest";
import { terminateCommandGroup } from "../src/workload/agents/command-process-group.js";

afterEach(() => vi.useRealTimers());
it("waits for descendants and kills the whole group after the grace", async () => {
  vi.useFakeTimers();
  let alive = true;
  const signal = vi.fn((value: NodeJS.Signals) => {
    if (value === "SIGKILL") alive = false;
  });
  const done = vi.fn();
  const pending = terminateCommandGroup({ signal, alive: () => alive }).then(
    done
  );
  await vi.advanceTimersByTimeAsync(4_990);
  expect(done).not.toHaveBeenCalled();
  expect(signal.mock.calls).toEqual([["SIGTERM"]]);
  await vi.advanceTimersByTimeAsync(20);
  await pending;
  expect(signal.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  expect(done).toHaveBeenCalledOnce();
});
it("does not leave a kill timer after the process tree exits", async () => {
  vi.useFakeTimers();
  let alive = true;
  const signal = vi.fn();
  const pending = terminateCommandGroup({ signal, alive: () => alive });
  alive = false;
  await vi.advanceTimersByTimeAsync(10);
  await pending;
  expect(signal).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects probe and escalation errors instead of throwing from a timer", async () => {
  vi.useFakeTimers();
  let probes = 0;
  const pending = terminateCommandGroup({
    signal: vi.fn(),
    alive: () => {
      if (++probes > 1) throw new Error("probe denied");
      return true;
    },
  });
  const rejected = expect(pending).rejects.toThrow("probe denied");
  await vi.advanceTimersByTimeAsync(10);
  await rejected;
});
