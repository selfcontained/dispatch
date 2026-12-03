import { describe, expect, it, vi } from "vitest";
import type { ChatTurnEntry } from "@dispatch/shared";
import {
  classifyLead,
  DECISION_TIMEOUT_MS,
  LEAD_QUESTION,
  LeadSurfacer,
} from "../src/chat/lead-surfacing.js";
import type { DecisionsResponse } from "../src/chat/decisions-client.js";

function entry(
  lead: string,
  final: string,
  overrides: Partial<ChatTurnEntry> = {}
): ChatTurnEntry {
  return {
    type: "turn",
    id: "t1",
    agentId: "agt_1",
    at: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    prompt: { source: "chat", text: "Why does this fail?", attachments: [] },
    trace: { startedAt: "2026-12-02T00:00:00.000Z", steps: [] },
    result: { text: `${lead}\n\n${final}`, streaming: false, lead },
    settled: true,
    interrupted: false,
    ...overrides,
  } as ChatTurnEntry;
}

const prose = (n: number) => "The cause is the cache key. ".repeat(n).trim();
const table = (rows: number) =>
  ["| option | cost |", "| - | - |"]
    .concat(Array.from({ length: rows }, (_, i) => `| o${i} | ${i} |`))
    .join("\n");

describe("classifyLead", () => {
  it("shows structured progress text far longer than the reply", () => {
    expect(classifyLead(entry(table(20), "Question posted above."))).toBe(
      "show"
    );
  });

  it("hides structured progress text the reply rivals", () => {
    expect(classifyLead(entry(table(3), prose(10)))).toBe("hide");
  });

  it("never surfaces a brief another agent launched", () => {
    const brief = entry(table(20), "Done.", {
      prompt: {
        source: "launch",
        text: "You are a builder…",
        launchedByAgentId: "agt_lead",
        attachments: [],
      },
    });
    expect(classifyLead(brief)).toBe("hide");
  });

  it("keeps a person's own launch prompt", () => {
    const own = entry(table(20), "Done.", {
      prompt: { source: "launch", text: "Fix it", attachments: [] },
    });
    expect(classifyLead(own)).toBe("show");
  });

  it("hides turns another agent or the system prompted", () => {
    for (const prompt of [
      { source: "agent", text: "x", attachments: [] },
      { source: "system", text: "x", attachments: [] },
    ] as ChatTurnEntry["prompt"][])
      expect(classifyLead(entry(table(20), "Done.", { prompt }))).toBe("hide");
  });

  it("hides short progress text and text the reply already outweighs", () => {
    expect(classifyLead(entry("Checking the tests.", "Fixed."))).toBe("hide");
    expect(classifyLead(entry(prose(25), prose(60)))).toBe("hide");
  });

  it("asks about long unstructured progress text", () => {
    expect(classifyLead(entry(prose(25), "Sent to the builder."))).toBe("ask");
  });

  it("hides unsettled, interrupted, failed and lead-less turns", () => {
    const long = (o: Partial<ChatTurnEntry>) =>
      classifyLead(entry(table(20), "Done.", o));
    expect(long({ settled: false })).toBe("hide");
    expect(long({ interrupted: true })).toBe("hide");
    expect(long({ error: "boom" })).toBe("hide");
    expect(
      classifyLead(
        entry("", "Done.", {
          result: { text: "Done.", streaming: false },
        })
      )
    ).toBe("hide");
  });
});

describe("LeadSurfacer", () => {
  const ok = (probability: number): DecisionsResponse => ({
    status: "ok",
    answers: {
      [LEAD_QUESTION.name]: {
        type: "predicate",
        name: LEAD_QUESTION.name,
        probability,
      },
    },
    usage: {},
    latencyMs: 5,
  });

  function setup(
    turn: ChatTurnEntry,
    opts: { ai?: boolean; decide?: DecisionsResponse | Error } = {}
  ) {
    const decide = vi.fn(async () => {
      if (opts.decide instanceof Error) throw opts.decide;
      return opts.decide ?? ok(0.95);
    });
    const deps = {
      loadEntry: vi.fn(async () => turn),
      configuration: vi.fn(async () => ({
        enabled: false,
        apiKey: opts.ai === false ? "" : "sk-test",
        progressTextEnabled: opts.ai !== false,
      })),
      decide,
      warn: vi.fn(),
    };
    return { surfacer: new LeadSurfacer(deps), deps, decide };
  }

  it("judges the turn as it will read once settled", async () => {
    const { surfacer, decide } = setup(
      entry(table(20), "Done.", { settled: false })
    );
    expect(await surfacer.verdict("agt_1", 7)).toEqual({
      show: true,
      by: "structure",
    });
    expect(decide).not.toHaveBeenCalled();
  });

  it("asks the Decisions API, bounded, and shows above the threshold", async () => {
    const { surfacer, decide } = setup(entry(prose(25), "Sent."));
    expect(await surfacer.verdict("agt_1", 7)).toEqual({
      show: true,
      by: "decision",
      probability: 0.95,
    });
    expect(decide).toHaveBeenCalledWith(
      "sk-test",
      expect.objectContaining({ final_reply: "Sent." }),
      [LEAD_QUESTION],
      { timeoutMs: DECISION_TIMEOUT_MS }
    );
  });

  it("records a score below the threshold as hidden", async () => {
    const { surfacer } = setup(entry(prose(25), "Sent."), { decide: ok(0.6) });
    expect(await surfacer.verdict("agt_1", 7)).toEqual({
      show: false,
      by: "decision",
      probability: 0.6,
    });
  });

  it("skips the API when the setting is off", async () => {
    const { surfacer, decide } = setup(entry(prose(25), "Sent."), {
      ai: false,
    });
    expect(await surfacer.verdict("agt_1", 7)).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  });

  it("keeps the text hidden when the API times out", async () => {
    const { surfacer } = setup(entry(prose(25), "Sent."), {
      decide: { status: "timeout", answers: {}, usage: {}, latencyMs: 3_000 },
    });
    expect(await surfacer.verdict("agt_1", 7)).toBeNull();
  });

  it("never throws", async () => {
    const { surfacer, deps } = setup(entry(prose(25), "Sent."), {
      decide: new Error("network"),
    });
    expect(await surfacer.verdict("agt_1", 7)).toBeNull();
    expect(deps.warn).toHaveBeenCalled();
  });
});
