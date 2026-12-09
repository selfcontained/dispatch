import { afterEach, expect, it, vi } from "vitest";
import {
  ARCHIVE_STOP_WAIT_MS,
  waitForArchiveStop,
} from "../src/agents/archive-stop-wait.js";

afterEach(() => vi.useRealTimers());
it("waits for an in-flight stop but proceeds after the hook and termination budget", async () => {
  vi.useFakeTimers();
  const done = vi.fn();
  const wait = waitForArchiveStop(new Promise(() => {})).then(done);
  await vi.advanceTimersByTimeAsync(ARCHIVE_STOP_WAIT_MS - 1);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await wait;
  expect(done).toHaveBeenCalledOnce();
});
it("continues immediately when stop fails and clears the deadline", async () => {
  vi.useFakeTimers();
  await waitForArchiveStop(Promise.reject(new Error("stop failed")));
  expect(vi.getTimerCount()).toBe(0);
});
