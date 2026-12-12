import { describe, it, expect, vi } from "vitest";
import { ConnectionQuota } from "../../src/host/quota.js";

describe("per-connection quota observations", () => {
  it.each([
    ["claude", "plan"],
    ["codex", "codex"],
  ])(
    "projects only general %s windows and clears replaced snapshots",
    (engine, poolId) => {
      const quota = new ConnectionQuota(engine);
      const resetsAt = "2099-12-12T20:00:00.000Z";
      quota.update({
        accountId: "secret",
        pools: [
          {
            poolId: "credits",
            meters: [
              {
                meterId: "balance",
                remaining: 700,
                usedPercent: 90,
                window: "P7D",
              },
            ],
          },
          {
            poolId: "seven_day_fable",
            meters: [{ meterId: "seven_day", usedPercent: 90, window: "P7D" }],
          },
          {
            poolId,
            meters: [
              { meterId: "monthly", usedPercent: 2, window: "P30D" },
              { meterId: "hour", usedPercent: -1, window: "PT5H" },
              {
                meterId: "one",
                usedPercent: 36.7,
                window: "PT5H",
                resetsAt: "bad",
              },
              { meterId: "two", usedPercent: 44, window: "P7D", resetsAt },
            ],
          },
        ],
      });
      expect(quota.takeChange()).toEqual({
        quota: {
          engine,
          observedAt: expect.any(String),
          windows: [
            { kind: "five_hour", usedPercent: 36.7 },
            { kind: "weekly", usedPercent: 44, resetsAt },
          ],
        },
      });
      expect(quota.takeChange()).toEqual({});
      quota.update({ pools: [] });
      expect(quota.takeChange().quota?.windows).toEqual([]);
    }
  );

  it("bounds an unresponsive read and sends no more until the first settles", async () => {
    vi.useFakeTimers();
    const quota = new ConnectionQuota("codex");
    const request = vi.fn().mockReturnValue(new Promise(() => {}));
    const data = { poolId: "codex", meterId: "primary" };
    try {
      const first = quota.resetForError(data, { request });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(first).resolves.toBeUndefined();
      expect(request.mock.calls[0]?.[2].cancellationSignal.aborted).toBe(true);
      await expect(
        quota.resetForError(data, { request })
      ).resolves.toBeUndefined();
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not restore the previous account when a read races sign-out", async () => {
    const quota = new ConnectionQuota("codex");
    const data = { poolId: "codex", meterId: "primary" };
    const request = vi.fn().mockResolvedValue({
      pools: [
        {
          poolId: "codex",
          meters: [
            {
              meterId: "primary",
              status: "exceeded",
              window: "PT5H",
              usedPercent: 100,
              resetsAt: "2099-12-12T00:00:00Z",
            },
          ],
        },
      ],
    });
    const read = quota.resetForError(data, { request });
    quota.update({ pools: [] });
    await expect(read).resolves.toBeUndefined();
    expect(quota.takeChange().quota?.windows).toEqual([]);
  });

  it("does not infer exhaustion from an unrelated or stale window", async () => {
    const quota = new ConnectionQuota("claude");
    const request = vi.fn();
    quota.update({
      pools: [
        {
          poolId: "plan",
          meters: [
            {
              meterId: "one",
              status: "exceeded",
              resetsAt: "2020-01-01T00:00:00Z",
            },
            {
              meterId: "two",
              status: "available",
              resetsAt: "2099-12-12T00:00:00Z",
            },
          ],
        },
      ],
    });
    for (const meterId of ["one", "two"])
      await expect(
        quota.resetForError({ poolId: "plan", meterId })
      ).resolves.toBeUndefined();
    await expect(
      quota.resetForError({ poolId: "plan" }, { request })
    ).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });
});
