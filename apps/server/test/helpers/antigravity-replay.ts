import type * as acp from "@agentclientprotocol/sdk";

import type { FakeTurn } from "./fake-acp-agent.js";

type WireMessage = {
  id?: number;
  method?: string;
  params?: { update?: acp.SessionUpdate; prompt?: acp.ContentBlock[] };
  result?: acp.PromptResponse;
};

export type RecordedTrace = {
  scenario: string;
  wire: Array<{ t: number; dir: "client" | "agent"; msg: WireMessage }>;
};

/**
 * Replays a recorded `agy acp` steering trace through the fake ACP agent.
 * The trace is cut at each request the client sent (a `session/prompt` or
 * `session/cancel`); what the engine sent after that request, up to the
 * next one, plays when the driver sends the matching request. Prompt
 * responses resolve the driver's request in the position the engine
 * answered it, so an earlier prompt answering only once a later one
 * arrives (the Antigravity handoff) happens here exactly as recorded.
 */
export function replayAntigravity(trace: RecordedTrace): {
  turn: FakeTurn;
  /** Prompt texts in the order the trace sent them. */
  prompts: string[];
  /** The last request's recorded result, which a turn settles with. */
  results: acp.PromptResponse[];
} {
  type Segment = { request: WireMessage; replies: WireMessage[] };
  const segments: Segment[] = [];
  for (const { dir, msg } of trace.wire) {
    if (dir === "client") segments.push({ request: msg, replies: [] });
    else segments.at(-1)?.replies.push(msg);
  }
  const promptSegments = segments.filter(
    (s) => s.request.method === "session/prompt"
  );
  const cancelSegment = segments.find(
    (s) => s.request.method === "session/cancel"
  );
  const answer = new Map<number, (r: acp.PromptResponse) => void>();
  const answered = new Map<number, acp.PromptResponse>();
  let sent = 0;
  let emitLatest: ((update: acp.SessionUpdate) => Promise<void>) | undefined;

  const play = async (segment: Segment) => {
    for (const msg of segment.replies) {
      if (msg.method === "session/update" && msg.params?.update) {
        await emitLatest?.(msg.params.update);
      } else if (msg.id !== undefined && msg.result) {
        const resolve = answer.get(msg.id);
        if (resolve) resolve(msg.result);
        else answered.set(msg.id, msg.result);
      }
      // Let the driver observe each message as its own wire frame.
      await new Promise((r) => setTimeout(r, 0));
    }
  };

  const turn: FakeTurn = async (_text, emit, _ask, signal) => {
    const segment = promptSegments[sent++];
    if (!segment || segment.request.id === undefined)
      throw new Error(`trace ${trace.scenario} has no prompt #${sent}`);
    const id = segment.request.id;
    emitLatest = emit;
    const result = new Promise<acp.PromptResponse>((resolve) => {
      const early = answered.get(id);
      if (early) resolve(early);
      else answer.set(id, resolve);
    });
    signal.addEventListener(
      "abort",
      () => {
        if (cancelSegment) void play(cancelSegment);
      },
      { once: true }
    );
    void play(segment);
    return (await result) as Awaited<ReturnType<FakeTurn>>;
  };

  return {
    turn,
    prompts: promptSegments.map((s) =>
      (s.request.params?.prompt ?? [])
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("")
    ),
    results: trace.wire
      .filter((w) => w.dir === "agent" && w.msg.result)
      .map((w) => w.msg.result!),
  };
}
