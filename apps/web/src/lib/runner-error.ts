const reported = new Set<unknown>();

/** Keep runner transport details in diagnostics, with concise screen copy. */
export function runnerError(
  error: unknown,
  message = "Couldn’t complete the request"
) {
  if (error != null && !reported.has(error)) {
    console.error("Runner request failed", error);
    reported.add(error);
    // Bound diagnostics retained by long-lived tabs.
    if (reported.size > 100) reported.delete(reported.values().next().value);
  }
  return message;
}
