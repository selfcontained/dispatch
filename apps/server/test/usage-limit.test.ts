import { describe, expect, it } from "vitest";
import { usageLimitLabel, usageLimitResetIn } from "@dispatch/shared";

import { parseResetIn, usageLimitStop } from "../src/agents/acp/usage-limit.js";

const END = "2026-12-09T13:11:01.000Z";
const at = (ms: number) => new Date(Date.parse(END) + ms).toISOString();

describe("usageLimitStop", () => {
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

  it("needs a reset time before a reply counts as a notice", () => {
    expect(
      usageLimitStop({ reply: "Quota limits explained: …", endedAt: END })
    ).toBeNull();
    expect(
      usageLimitStop({
        reply: "Line one\nYou hit the usage limit. Resets in 2d 3h",
        endedAt: END,
      })
    ).toEqual({
      message: "You hit the usage limit. Resets in 2d 3h",
      resetsAt: at((2 * 24 + 3) * 3600 * 1000),
    });
    expect(
      usageLimitStop({
        reply: `${"x".repeat(2_100)} quota reached. Resets in 1h`,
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
