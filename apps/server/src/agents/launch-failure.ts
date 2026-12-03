import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import type { BlockLaunchFailure } from "@dispatch/shared";

import { RunnerUnavailable } from "./remote/errors.js";

export type LaunchFailureKind = BlockLaunchFailure["kind"];

/**
 * Launches trust the runner's last report instead of asking it first. When
 * that report was stale, the real start fails here; this names which part
 * was stale so the failure can say what to fix and the report can be
 * corrected. Undefined for every other failure.
 */
export function classifyLaunchFailure(
  error: unknown
): LaunchFailureKind | undefined {
  if (error instanceof RunnerUnavailable) return "runner_unavailable";
  if (error instanceof RunnerCallError) {
    if (error.details === "engine_missing") return "engine_missing";
    if (error.code === "unavailable" || error.code === "host_gone")
      return "runner_unavailable";
  }
  const message = error instanceof Error ? error.message : String(error);
  if (
    /Could not find the \S+ CLI|is not installed on this machine/.test(message)
  )
    return "engine_missing";
  if (/sign-in required/i.test(message)) return "signed_out";
  if (/requires \S+ \S+ or later/.test(message)) return "incompatible";
  if (
    /runner is (?:disconnected|unavailable)|session runner is unavailable|runner workspace is unavailable|did not come back in time/i.test(
      message
    )
  )
    return "runner_unavailable";
  return undefined;
}

/** What went wrong, on which runner, in words the launch card shows. */
export function launchFailureMessage(
  kind: LaunchFailureKind,
  engine: string,
  runner: string
): string {
  switch (kind) {
    case "engine_missing":
      return `${engine} isn’t installed on ${runner}.`;
    case "signed_out":
      return `${engine} is signed out on ${runner}.`;
    case "incompatible":
      return `${engine} on ${runner} needs an update to work with Dispatch.`;
    case "runner_unavailable":
      return `${runner} isn’t connected, so the agent didn’t start.`;
  }
}
