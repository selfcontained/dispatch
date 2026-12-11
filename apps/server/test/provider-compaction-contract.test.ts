import "./setup-runner-identity.js";
import { describe, expect, it } from "vitest";
import fixtures from "./fixtures/provider-compaction-steps.json";
import { assembleTurns, type TurnSourceRow } from "../src/chat/turns.js";
function stepFromPayload(
  sample: (typeof fixtures.samples)[number],
  payload: Record<string, unknown>,
  live: boolean
) {
  const createdAt = new Date(sample.createdAt);
  const rows: TurnSourceRow[] = [
    {
      id: 1,
      seq: 1,
      kind: "turn",
      key: null,
      payload: {
        state: "started",
        prompt: { source: "system", text: "fixture" },
      },
      createdAt: new Date(createdAt.getTime() - 1),
      updatedAt: createdAt,
    },
    {
      id: sample.seq,
      seq: sample.seq,
      kind: "compaction",
      key: sample.key,
      payload,
      createdAt,
      updatedAt: new Date(live ? sample.createdAt : sample.updatedAt),
    },
  ];
  return assembleTurns(rows, new Map())[0].trace.steps[0];
}

describe("stored provider compaction steps", () => {
  it.each(fixtures.samples)("projects $runtime/$model seq$seq", (sample) => {
    expect(
      stepFromPayload(sample, { status: "in_progress", summary: "" }, true)
    ).toEqual(sample.liveStep);
    expect(stepFromPayload(sample, sample.payload, false)).toMatchObject(
      sample.terminalStep
    );
  });
});
