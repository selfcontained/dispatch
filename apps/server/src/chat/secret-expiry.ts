/** How often provided secrets are checked against their TTL. */
export const SECRET_EXPIRY_INTERVAL_MS = 15_000;

/**
 * Delete secrets past their TTL on a timer. Driven from the stored
 * `expiresAt`, so a timer lost to a restart costs nothing: the startup
 * sweep removes everything anyway.
 */
export function startSecretExpiry(
  streams: { expireSecrets: (now?: Date) => Promise<number> },
  log: { warn: (obj: object, msg: string) => void },
  intervalMs = SECRET_EXPIRY_INTERVAL_MS
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void streams
      .expireSecrets()
      .catch((err: unknown) => log.warn({ err }, "secret expiry failed"))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
