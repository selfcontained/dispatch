/**
 * A turn the provider's usage limit stopped, read from the engine's own words.
 *
 * Engines report a spent quota differently: Claude's adapter tags the error
 * (`usage_limit` → `quota_exhausted`); Antigravity fails the turn with, or
 * replies with, the provider's text ("RESOURCE_EXHAUSTED (code 429):
 * Individual quota reached… Resets in 4h8m12s."). Nothing here polls: the
 * verdict and the reset time come from that one message when the turn ends.
 */
export const QUOTA_EXHAUSTED = "quota_exhausted";

const QUOTA_TEXT = /RESOURCE_EXHAUSTED|\bquota\b|\busage limit\b/i;
const RESETS_IN = /\bresets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i;
/** A reply is a limit notice only when it is short and says when it lifts. */
const NOTICE_MAX_CHARS = 2_000;
const MESSAGE_MAX_CHARS = 300;

const UNIT_MS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
};

/** "4h8m12s" → milliseconds; null when nothing parses. */
export function parseResetIn(text: string): number | null {
  const match = RESETS_IN.exec(text);
  if (!match) return null;
  let total = 0;
  for (const [, amount, unit] of match[1]!.matchAll(/(\d+)\s*([dhms])/gi))
    total += Number(amount) * UNIT_MS[unit!.toLowerCase()]!;
  return total > 0 ? total : null;
}

/** The line that names the limit, bounded for a status row. */
function noticeLine(text: string): string {
  const line =
    text
      .split("\n")
      .map((part) => part.trim())
      .find((part) => QUOTA_TEXT.test(part)) ?? text.trim();
  return line.length > MESSAGE_MAX_CHARS
    ? `${line.slice(0, MESSAGE_MAX_CHARS - 1)}…`
    : line;
}

export type UsageLimitStop = {
  /** The engine's message, as the turn's error. */
  message: string;
  /** When the engine said the limit lifts; null when it did not say. */
  resetsAt: string | null;
};

/**
 * Whether a settling turn was stopped by a usage limit. `error`/`errorKind`
 * are the failed prompt's; `reply` is the turn's last assistant text, for an
 * engine that answers with the notice and ends the turn normally. `endedAt`
 * anchors a relative reset ("Resets in 4h") to the turn's own end.
 */
export function usageLimitStop(input: {
  error?: string | null;
  errorKind?: string | null;
  reply?: string | null;
  endedAt: string;
}): UsageLimitStop | null {
  const error = input.error?.trim() || null;
  const reply = input.reply?.trim() || null;
  let source: string | null = null;
  if (error) {
    // Another category the engine named (sign-in, rate limit) stands.
    if (
      input.errorKind === QUOTA_EXHAUSTED ||
      ((!input.errorKind || input.errorKind === "unknown") &&
        QUOTA_TEXT.test(error))
    )
      source = error;
  } else if (
    reply &&
    reply.length <= NOTICE_MAX_CHARS &&
    QUOTA_TEXT.test(reply) &&
    RESETS_IN.test(reply)
  ) {
    source = reply;
  }
  if (!source) return null;
  const resetMs = parseResetIn(source);
  const endedMs = Date.parse(input.endedAt);
  return {
    message: noticeLine(source),
    resetsAt:
      resetMs !== null && Number.isFinite(endedMs)
        ? new Date(endedMs + resetMs).toISOString()
        : null,
  };
}
