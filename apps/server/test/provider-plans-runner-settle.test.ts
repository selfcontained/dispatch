import { afterEach, expect, it, vi } from "vitest";
import { createProviderPlansReporter } from "../src/agents/provider-plans-reporter.js";

afterEach(() => vi.useRealTimers());

it("publishes a runner's settled initial usage without forcing another provider probe", async () => {
  vi.useFakeTimers();
  const load = vi.fn(async () => ({
    checkedAt: new Date().toISOString(),
    providers: [
      {
        engine: "antigravity" as const,
        plan: null,
        observedAt: null,
        windows: [],
        checking: true,
      },
    ],
  }));
  const reporter = createProviderPlansReporter({ load });
  const changed = vi.fn();
  reporter.onReport(changed);
  await reporter();
  load.mockResolvedValueOnce({
    checkedAt: new Date().toISOString(),
    providers: [
      {
        engine: "antigravity",
        plan: null,
        observedAt: null,
        windows: [],
        checking: false,
      },
    ],
  });
  await vi.advanceTimersByTimeAsync(12_000);
  expect(load).toHaveBeenCalledTimes(2);
  expect(load).toHaveBeenLastCalledWith({ force: true });
  expect(changed.mock.lastCall?.[0].providers[0].checking).toBe(false);
  reporter.invalidate();
});

it("cancels a pending settled read when the runner report is invalidated", async () => {
  vi.useFakeTimers();
  const load = vi.fn(async () => ({
    checkedAt: new Date().toISOString(),
    providers: [
      {
        engine: "antigravity" as const,
        plan: null,
        observedAt: null,
        windows: [],
        checking: true,
      },
    ],
  }));
  const reporter = createProviderPlansReporter({ load });
  await reporter();
  reporter.invalidate();
  await vi.advanceTimersByTimeAsync(12_000);
  expect(load).toHaveBeenCalledTimes(1);
});

it("retains a reported runner snapshot during Checking but accepts explicit sign-out", async () => {
  const good = {
    engine: "antigravity" as const,
    plan: "Pro",
    observedAt: new Date().toISOString(),
    windows: [
      { id: "weekly", label: "Weekly", usedPercent: 20, resetsAt: null },
    ],
  };
  const load = vi
    .fn()
    .mockResolvedValueOnce({ checkedAt: good.observedAt, providers: [good] })
    .mockResolvedValueOnce({
      checkedAt: good.observedAt,
      providers: [{ ...good, observedAt: null, windows: [], checking: true }],
    })
    .mockResolvedValueOnce({
      checkedAt: good.observedAt,
      providers: [
        {
          ...good,
          plan: null,
          observedAt: null,
          windows: [],
          unavailableReason: "Signed out",
        },
      ],
    });
  const reporter = createProviderPlansReporter({ load }, 0);
  await reporter();
  expect((await reporter()).providers[0]).toEqual(good);
  expect((await reporter()).providers[0]).toMatchObject({
    plan: null,
    windows: [],
    unavailableReason: "Signed out",
  });
  reporter.invalidate();
});
