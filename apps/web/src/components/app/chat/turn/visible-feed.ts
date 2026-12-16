import type { StreamEntry } from "@dispatch/shared";

import { turnAnswerText } from "./answer-text";
import {
  foldAttachments,
  isSentTo,
  type FoldedEntry,
} from "./turn-attachments";

export function backgroundLabel(entry: StreamEntry | null | undefined) {
  const block = entry?.block;
  return block?.origin === "turn" &&
    block.kind === "text" &&
    !block.turn?.error &&
    !block.turn?.interrupted
    ? block.data?.backgroundTurn
    : undefined;
}

/** Hide only a proven successful no-op; missing historical data stays visible. */
export function isEmptySuccessfulTurn(
  entry: StreamEntry,
  folded: readonly FoldedEntry[] | undefined
): boolean {
  const { block } = entry;
  const turn = block.turn;
  if (
    !turn ||
    turn.settled !== true ||
    turn.interrupted !== false ||
    turn.trace?.finalResult !== "ok" ||
    !Array.isArray(turn.trace.steps) ||
    turn.trace.steps.length > 0 ||
    turn.trace.detailsOmitted ||
    turn.result?.streaming ||
    turn.result?.truncated ||
    turn.error !== undefined ||
    turn.errorKind !== undefined ||
    turn.retry !== undefined ||
    turn.plan?.length ||
    turn.questions?.length
  ) {
    return false;
  }
  // A turn can carry a normal block's content and conversation controls too.
  // Keep unresolved or unfamiliar block shapes rather than losing their access.
  if (
    block.kind !== "text" ||
    // Text blocks have no state; retain unexpected historical/actionable shapes.
    block.state !== null ||
    block.author.kind !== "agent" ||
    block.toAgentId !== null ||
    block.sharedMessage ||
    !Array.isArray(block.attachments) ||
    block.attachments.length > 0 ||
    block.blocks?.length ||
    block.inputReply ||
    block.replyCount ||
    block.unreadReplies ||
    block.lastReplyAt ||
    block.repliers?.length ||
    block.reactions?.length ||
    block.delivery?.length ||
    block.data?.responseTo?.length ||
    block.data?.scheduledMessageId ||
    block.data?.scheduledMessage ||
    folded?.length
  ) {
    return false;
  }
  // Match TurnAnswer and the copy action: assembled result text wins even
  // when empty; the persisted block snapshot is only a fallback.
  const answer = turnAnswerText(block, turn);
  return typeof answer === "string" && answer.trim().length === 0;
}

/**
 * A send the page agent's column keeps quiet: its own successful post to
 * another agent. A failed delivery stays so it can be retried, and a send a
 * person has replied under stays as the way into that thread. Revealing
 * one is never a new arrival.
 */
export function isQuietSend(entry: StreamEntry, agentId?: string): boolean {
  return (
    isSentTo(entry, agentId) &&
    entry.block.kind === "text" &&
    !entry.block.delivery?.some((d) => d.state === "failed") &&
    !entry.block.repliers?.some((r) => r.kind === "user")
  );
}

/**
 * Determine ownership before hiding no-ops. Return the original unfolded rows:
 * the renderer still needs them to fold attachments under their owning turns.
 * The pane uses the same projection for arrivals, landing and scroll targets.
 *
 * The page agent's own sends to other agents are agent-to-agent traffic, not
 * part of its chat: they stay out of its column unless background turns are
 * shown, the send (or the turn it folds into) is the one being inspected,
 * or it is in `keep` (a send retried here keeps showing its receipt).
 */
export function visibleFeedEntries(
  entries: StreamEntry[],
  agentId?: string,
  reveal?: string | true | null,
  keep?: ReadonlySet<string>
): StreamEntry[] {
  const fold = foldAttachments(entries, agentId);
  const ownerOf = new Map<string, string>();
  for (const [turnId, list] of fold.folded)
    for (const entry of list) ownerOf.set(entry.id, turnId);
  const hiddenTurns = new Set(
    fold.entries
      .filter((entry) => backgroundLabel(entry))
      .filter((entry) => reveal !== true && entry.id !== reveal)
      .map((entry) => entry.id)
  );
  const quietSend = (entry: StreamEntry) => {
    if (
      !isQuietSend(entry, agentId) ||
      reveal === true ||
      entry.id === reveal ||
      keep?.has(entry.id)
    )
      return false;
    const owner = ownerOf.get(entry.id);
    // An internal “Sent to” folded into hidden background work stays with
    // that work, in any view.
    if (owner && hiddenTurns.has(owner)) return true;
    return agentId !== undefined && (owner === undefined || owner !== reveal);
  };
  const hidden = new Set(entries.filter(quietSend).map((entry) => entry.id));
  for (const entry of fold.entries) {
    if (
      hiddenTurns.has(entry.id) ||
      (!backgroundLabel(entry) &&
        isEmptySuccessfulTurn(
          entry,
          fold.folded.get(entry.id)?.filter((item) => !hidden.has(item.id))
        ))
    )
      hidden.add(entry.id);
  }
  return hidden.size > 0
    ? entries.filter((entry) => !hidden.has(entry.id))
    : entries;
}
