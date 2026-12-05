import { expect, it, vi } from "vitest";
import { SharedCheckoutWatches } from "../src/workload/agents/checkout-watch.js";
it("shares one watch between readers and reopens after an OS watch fails", () => {
  const close = vi.fn();
  const open = vi.fn(
    (_root: string, _changed: () => void, _closed: () => void) => close
  );
  const watches = new SharedCheckoutWatches(open);
  const first = vi.fn(),
    second = vi.fn(),
    end = vi.fn();
  const unsubscribe = watches.subscribe("/checkout", first, end);
  watches.subscribe("/checkout", second, end);
  expect(open).toHaveBeenCalledTimes(1);
  open.mock.calls[0]![1]();
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
  unsubscribe();
  expect(close).not.toHaveBeenCalled();
  open.mock.calls[0]![2]();
  expect(end).toHaveBeenCalledTimes(1);
  watches.subscribe("/checkout", first, end)();
  expect(open).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledTimes(1);
});
