import type { ChatTurnEntry } from "@dispatch/shared";
import type { StreamEventRow } from "../agents/acp/stream-store.js";
import {
  requestDecisions,
  type DecisionQuestion,
  type DecisionsResponse,
} from "./decisions-client.js";
import type { ShadowConfig } from "./routing-shadow.js";

/**
 * Readers who hide progress text see only a turn's final reply. Sometimes
 * the agent answered mid-turn and closed with a one-liner ("the question is
 * posted above"), so the answer sits in the hidden part. This decides, once
 * a turn settles, whether its progress text should be shown anyway.
 *
 * The gates were fitted on labelled production turns: briefs from another
 * agent never needed it; structured progress text far longer than the reply
 * almost always did; short progress text, or a reply that already outweighs
 * it, never did. Only what is left goes to the Decisions API.
 */
export type LeadVerdict =
  | { show: true; by: "structure" }
  | { show: boolean; by: "decision"; probability: number };

export type LeadGate = "show" | "hide" | "ask";

/** Markdown structure: a heading, table row, code fence, or a list of three. */
const STRUCTURE = /(^#{1,6} |^\|.*\|\s*$|^```|(^\s*([-*+]|\d+[.)]) .*\n){3})/m;
const MIN_ASK_CHARS = 500;
const STRUCTURE_RATIO = 3;
const COVERED_RATIO = 2;
export const SHOW_THRESHOLD = 0.9;

/** Only a person's own post is a question someone is waiting on. */
export function isPersonPrompt(prompt: ChatTurnEntry["prompt"]): boolean {
  if (prompt.source === "chat") return true;
  return prompt.source === "launch" && !prompt.launchedByAgentId;
}

export function classifyLead(entry: ChatTurnEntry): LeadGate {
  const lead = entry.result?.lead?.trim();
  if (!entry.settled || entry.interrupted || entry.error || !lead)
    return "hide";
  if (!isPersonPrompt(entry.prompt)) return "hide";
  const final = entry.result!.text.slice(entry.result!.lead!.length).trim();
  if (!final) return "hide";
  if (STRUCTURE.test(lead))
    return lead.length >= STRUCTURE_RATIO * final.length ? "show" : "hide";
  if (
    lead.length < MIN_ASK_CHARS ||
    final.length >= COVERED_RATIO * lead.length
  )
    return "hide";
  return "ask";
}

export const LEAD_QUESTION: DecisionQuestion = {
  type: "predicate",
  name: "show_progress",
  instructions:
    "The evidence is one turn of a coding agent in a chat UI. `user_prompt` is what the user asked. `progress_text` is text the agent wrote mid-turn, between tool calls; the UI hides it behind a collapsed toggle. `final_reply` is the only text the user sees by default. " +
    "Answer true when progress_text contains information the user needs for their prompt that final_reply does NOT already include or adequately summarise, so hiding it would leave the user missing something or confused. That includes a direct answer to a question the user asked, even a short one, as well as findings, a diagnosis, a plan or proposal, options and tradeoffs, a draft they asked for, a question or caveat requiring their attention, or a URL/command/value. " +
    "Answer false when progress_text is narration of what the agent is doing, intermediate observations, or content the final reply already covers. Extra nice-to-have detail is false when the final reply covers the essentials.",
};

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/** Bounded evidence for one turn. */
export function leadEvidence(entry: ChatTurnEntry) {
  const lead = entry.result?.lead ?? "";
  return {
    user_prompt: clip(entry.prompt.text, 4_000),
    progress_text: clip(lead, 12_000),
    final_reply: clip(
      (entry.result?.text ?? "").slice(lead.length).trim(),
      4_000
    ),
  };
}

type Deps = {
  loadEntry(agentId: string, turnId: number): Promise<ChatTurnEntry | null>;
  configuration(): Promise<ShadowConfig>;
  patchTurn(
    turnId: number,
    patch: { leadVerdict: LeadVerdict }
  ): Promise<unknown>;
  republish(agentId: string, turnRow: StreamEventRow): Promise<void>;
  decide?: typeof requestDecisions;
  warn(err: unknown, msg: string): void;
};

export class LeadSurfacer {
  constructor(private readonly deps: Deps) {}

  /** Judge a settled turn; never throws. */
  async evaluate(input: {
    agentId: string;
    turnRow: StreamEventRow;
  }): Promise<LeadVerdict | null> {
    try {
      const entry = await this.deps.loadEntry(input.agentId, input.turnRow.id);
      if (!entry) return null;
      const gate = classifyLead(entry);
      if (gate === "hide") return null;
      let verdict: LeadVerdict;
      if (gate === "show") {
        verdict = { show: true, by: "structure" };
      } else {
        const config = await this.deps.configuration();
        if (!config.progressTextEnabled || !config.apiKey) return null;
        const response: DecisionsResponse = await (
          this.deps.decide ?? requestDecisions
        )(config.apiKey, leadEvidence(entry), [LEAD_QUESTION]);
        const answer = response.answers[LEAD_QUESTION.name];
        if (response.status !== "ok" || answer?.type !== "predicate")
          return null;
        verdict = {
          show: answer.probability >= SHOW_THRESHOLD,
          by: "decision",
          probability: answer.probability,
        };
      }
      const row = await this.deps.patchTurn(input.turnRow.id, {
        leadVerdict: verdict,
      });
      if (verdict.show)
        await this.deps.republish(input.agentId, row as StreamEventRow);
      return verdict;
    } catch (err) {
      this.deps.warn(err, "progress text surfacing failed");
      return null;
    }
  }
}
