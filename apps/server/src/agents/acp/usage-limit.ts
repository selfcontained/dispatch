import { z } from "zod/v4";

/**
 * A turn stopped by a provider usage limit.
 *
 * ACP quota errors arrive as `quota_exhausted` and can supply an absolute
 * reset time. Older adapters and Antigravity can instead supply a relative
 * time in the error or a short notice at the end of a reply.
 */
export const QUOTA_EXHAUSTED = "quota_exhausted";

/**
 * The provider's own wording for a spent plan, not words about quotas: an OS
 * "Disk quota exceeded" or an agent's note that a limit "resets in 2h" are
 * not stops.
 */
const PROVIDER_LIMIT =
  /RESOURCE_EXHAUSTED|\b(?:quota|usage limit)\s+reached\b|\b(?:reached|exhausted|hit)\s+your\s+(?:\w+\s+)?(?:quota|usage limit)/i;
/** An engine that answers with the notice says it first, or ends on agy's marker. */
const NOTICE_REPLY =
  /^(?:[^\n:]{0,80}error[^\n:]{0,80}:\s*)?(?:individual quota reached|(?:you(?:'ve|\s+have)\s+)?(?:reached|exhausted|hit)\s+your\s+(?:\w+\s+)?(?:quota|usage limit))|RESOURCE_EXHAUSTED \(code 429\)\.?$/i;
const RESETS_IN = /\bresets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i;
const ABSOLUTE_RESET = z.iso.datetime({ offset: true });
/** A notice is a short message of its own, not part of an answer. */
const NOTICE_MAX_CHARS = 600;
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
      .find((part) => PROVIDER_LIMIT.test(part)) ?? text.trim();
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
 * anchors a relative reset ("Resets in 4h") to the turn's own end. It is
 * when the server records the settle: a settle the host replays late (after a
 * restart or a runner disconnect) reads the reset later than the engine meant,
 * since the settle event carries no host time.
 */
export function usageLimitStop(input: {
  error?: string | null;
  errorKind?: string | null;
  resetsAt?: string;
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
        PROVIDER_LIMIT.test(error))
    )
      source = error;
  } else if (
    reply &&
    reply.length <= NOTICE_MAX_CHARS &&
    NOTICE_REPLY.test(reply) &&
    RESETS_IN.test(reply)
  ) {
    source = reply;
  }
  if (!source) return null;
  const absolute = ABSOLUTE_RESET.safeParse(input.resetsAt);
  const resetMs = absolute.success ? null : parseResetIn(source);
  const date = new Date(
    absolute.success
      ? absolute.data
      : resetMs !== null
        ? Date.parse(input.endedAt) + resetMs
        : NaN
  );
  return {
    message: noticeLine(source),
    resetsAt: Number.isFinite(date.getTime()) ? date.toISOString() : null,
  };
}
