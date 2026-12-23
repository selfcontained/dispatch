import { describe, expect, it } from "vitest";
import { hostEvent, journalEntry } from "../src/contract/events.js";
import * as archived7 from "./fixtures/update-compatibility/retained-v1/contract-7/events.js";
import * as archived8 from "./fixtures/update-compatibility/retained-v1/contract-8/events.js";

const previous = {
  type: "context_usage",
  used: 1200,
  size: 200000,
  cost: { amount: 0.25, currency: "USD" },
};
const current = { ...previous, model: "claude-sonnet-5[1m]" };
const entry = (event: object) => ({ v: 1, seq: 3, at: "now", event });

describe("context_usage model", () => {
  it("accepts the optional model and events without it", () => {
    for (const event of [current, previous, { ...previous, cost: undefined }])
      expect(hostEvent.check(event), JSON.stringify(event)).toBe(true);
    expect(journalEntry.check(entry(current))).toBe(true);
    expect(journalEntry.check(entry(previous))).toBe(true);
  });

  it.each([null, 5, {}, ["claude-opus-5-5"]])(
    "rejects a model that is not a string: %j",
    (model) => expect(hostEvent.check({ ...previous, model })).toBe(false)
  );

  it.each([
    ["contract-7", archived7],
    ["contract-8", archived8],
  ])("archived %s receivers accept events with the model", (_, archived) => {
    expect(archived.hostEvent.check(current)).toBe(true);
    expect(archived.journalEntry.check(entry(current))).toBe(true);
  });
});
