import { ApiError } from "./api";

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

/** Actionable config feedback without surfacing raw server diagnostics. */
export function agentConfigError(error: unknown, speed = false) {
  if (error instanceof ApiError) {
    if (error.status === 400)
      return speed ? "Choose another speed" : "Choose another model or effort";
    if (error.status === 409 && !speed)
      return "Settings locked until the turn ends";
    if (error.status === 404) return "Agent unavailable";
  }
  return speed ? "Couldn’t change speed" : "Couldn’t change model or effort";
}
