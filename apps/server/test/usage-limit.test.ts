import { describe, expect, it } from "vitest";
import { usageLimitLabel, usageLimitResetIn } from "@dispatch/shared";

import { parseResetIn, usageLimitStop } from "../src/agents/acp/usage-limit.js";

const END = "2026-12-09T13:11:01.000Z";
const at = (ms: number) => new Date(Date.parse(END) + ms).toISOString();

describe("usageLimitStop", () => {
  it("prefers an absolute reset, falls back on malformed values and ignores unrelated failures", () => {
    const input = {
      error: "Usage limit. Resets in 12m.",
      errorKind: "quota_exhausted",
      endedAt: END,
      resetsAt: "2026-12-09T10:00:00-05:00",
    };
    expect(usageLimitStop(input)?.resetsAt).toBe("2026-12-09T15:00:00.000Z");
    expect(usageLimitStop({ ...input, resetsAt: "later" })?.resetsAt).toBe(
      at(12 * 60_000)
    );
    expect(usageLimitStop({ ...input, errorKind: "rate_limited" })).toBeNull();
    expect(
      usageLimitStop({ resetsAt: input.resetsAt, endedAt: END })
    ).toBeNull();
  });

  it("reads agy's quota error and its reset", () => {
    expect(
      usageLimitStop({
        error:
          "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h8m12s.: RESOURCE_EXHAUSTED (code 429)",
        endedAt: END,
      })
    ).toEqual({
      message:
        "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h8m12s.: RESOURCE_EXHAUSTED (code 429)",
      resetsAt: at((4 * 3600 + 8 * 60 + 12) * 1000),
    });
  });

  it("reads a reply only when it is the provider's notice", () => {
    expect(
      usageLimitStop({
        reply: "You have reached your quota limits. Resets in 2d 3h",
        endedAt: END,
      })
    ).toEqual({
      message: "You have reached your quota limits. Resets in 2d 3h",
      resetsAt: at((2 * 24 + 3) * 3600 * 1000),
    });
    expect(
      usageLimitStop({
        reply:
          "Error: Individual quota reached. Resets in 1h.: RESOURCE_EXHAUSTED (code 429)",
        endedAt: END,
      })?.resetsAt
    ).toBe(at(3_600_000));
    expect(
      usageLimitStop({
        reply: `You have reached your quota. ${"x".repeat(700)} Resets in 1h`,
        endedAt: END,
      })
    ).toBeNull();
  });

  it.each([
    "Quota limits explained: …",
    "Your Claude weekly quota is at 62% used and resets in 3d 4h, so there's room…",
    "Codex has headroom. The Claude 5h usage limit resets in 2h 10m.",
    "Codex is at its usage limit and resets in 2h 5m, so I used Claude.",
    "I raised the quota; the counter resets in 5s now.",
    `Fixed. agy's "Individual quota reached… Resets in 4h8m12s." notice now marks the agent blocked; tests pass.`,
    "Your GitHub API quota is used up; it resets in 12m. I paused the sync and finished the rest.",
  ])("leaves an ordinary answer alone: %s", (reply) => {
    expect(usageLimitStop({ reply, endedAt: END })).toBeNull();
  });

  it("does not read an OS quota error as a provider limit", () => {
    expect(
      usageLimitStop({
        error: "ENOSPC: Disk quota exceeded, write",
        endedAt: END,
      })
    ).toBeNull();
  });

  it("lets another named category stand", () => {
    expect(
      usageLimitStop({
        error: "quota",
        errorKind: "authentication_required",
        endedAt: END,
      })
    ).toBeNull();
    expect(
      usageLimitStop({ error: "boom", errorKind: "unknown", endedAt: END })
    ).toBeNull();
  });

  it("parses compound durations", () => {
    expect(parseResetIn("Resets in 45s")).toBe(45_000);
    expect(parseResetIn("resets in 1h 5m")).toBe(3_900_000);
    expect(parseResetIn("resets soon")).toBeNull();
  });
});

describe("usageLimitLabel", () => {
  const now = Date.parse(END);
  it.each([
    [null, "Blocked by usage limit"],
    [at(7 * 60_000), "Blocked by usage limit · resets in 7m"],
    [at((4 * 60 + 7) * 60_000), "Blocked by usage limit · resets in 4h 7m"],
    [at(12 * 3_600_000), "Blocked by usage limit · resets in 12h"],
    [at(3 * 86_400_000), "Blocked by usage limit · resets in 3d"],
    [at(-60_000), "Blocked by usage limit · reset due"],
  ])("%s → %s", (resetsAt, label) => {
    expect(usageLimitLabel(resetsAt, now)).toBe(label);
  });
  it("gives the reset alone for the card", () => {
    expect(usageLimitResetIn(at(4 * 3_600_000), now)).toBe("resets in 4h");
  });
});
