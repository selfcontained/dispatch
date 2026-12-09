/**
 * An agent the provider's usage limit stopped, in a few words:
 * "Blocked by usage limit · resets in 4h". `now` is the caller's clock.
 */
export function usageLimitResetIn(
  resetsAt: string | null,
  now: number = Date.now()
): string | null {
  const at = resetsAt ? Date.parse(resetsAt) : NaN;
  if (!Number.isFinite(at)) return null;
  const minutes = Math.ceil((at - now) / 60_000);
  if (minutes <= 0) return "reset due";
  if (minutes < 60) return `resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return `resets in ${hours}h${hours < 10 && rest ? ` ${rest}m` : ""}`;
  }
  return `resets in ${Math.round(hours / 24)}d`;
}

export function usageLimitLabel(
  resetsAt: string | null,
  now: number = Date.now()
): string {
  const reset = usageLimitResetIn(resetsAt, now);
  return reset ? `Blocked by usage limit · ${reset}` : "Blocked by usage limit";
}
