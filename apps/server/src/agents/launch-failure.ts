import { LaunchOutcomeUncertain, LaunchHostStarted } from "./errors.js";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import type { BlockLaunchFailure } from "@dispatch/shared";

import {
  RunnerAcknowledgementLost,
  RunnerUnavailable,
} from "../runners/host.js";

export type LaunchFailureKind = BlockLaunchFailure["kind"];
export type ClassifiedLaunchFailure = {
  kind: LaunchFailureKind;
  /** The runner's own sentence for it, e.g. a compatibility error. */
  detail: string;
};

const ATTACHED = Symbol("launchFailure");

/**
 * Launches trust the runner's last report instead of asking it first. When
 * that report was stale, starting the engine fails; this names which part
 * was stale from the runner's own error, never from a log tail or another
 * launch stage, so the failure can say what to fix and the report can be
 * corrected. Undefined for everything else, including an outcome the
 * runner could not confirm (the host may be running).
 */
export function classifyStartError(
  error: unknown
): ClassifiedLaunchFailure | undefined {
  if (error instanceof RunnerAcknowledgementLost) return undefined;
  if (error instanceof RunnerCallError) {
    if (error.details === "engine_missing")
      return { kind: "engine_missing", detail: firstLine(error.message) };
    if (error.code === "unavailable")
      return { kind: "runner_unavailable", detail: firstLine(error.message) };
    return undefined;
  }
  if (error instanceof RunnerUnavailable)
    return { kind: "runner_unavailable", detail: firstLine(error.message) };
  const message = firstLine(
    error instanceof Error ? error.message : String(error)
  );
  // The host's own sentences (host/engine-spec.ts, host/driver.ts,
  // host/engine-compatibility.ts), as the host start reports them.
  if (/^(?:engine failed: )?Could not find the \S+ CLI\b/.test(message))
    return { kind: "engine_missing", detail: message };
  if (/\b\S+ sign-in required\. Run `/.test(message))
    return { kind: "signed_out", detail: message };
  const incompatible =
    /\b(\S+ requires \S+ [\d.]+ or later)\. Update the CLI/.exec(message);
  if (incompatible)
    return { kind: "incompatible", detail: `${incompatible[1]}.` };
  return undefined;
}

/** Carry a host start's classification on the error that reports it. */
export function withLaunchFailure<T extends Error>(
  error: T,
  failure: ClassifiedLaunchFailure | undefined
): T {
  if (failure) Object.defineProperty(error, ATTACHED, { value: failure });
  return error;
}

/**
 * What a failed launch's error says about a stale runner report: the host
 * start's own classification, or a runner that was not connected at all.
 */
export function launchFailureOf(
  error: unknown
): ClassifiedLaunchFailure | undefined {
  const attached =
    error && typeof error === "object"
      ? (error as { [ATTACHED]?: ClassifiedLaunchFailure })[ATTACHED]
      : undefined;
  if (attached) return attached;
  if (
    error instanceof RunnerUnavailable &&
    !(error instanceof RunnerAcknowledgementLost)
  )
    return { kind: "runner_unavailable", detail: firstLine(error.message) };
  return undefined;
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0]!.trim();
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

export function launchOutcomeUncertain(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    if (
      error instanceof LaunchOutcomeUncertain ||
      error instanceof RunnerAcknowledgementLost
    )
      return true;
    error = error.cause;
  }
  return false;
}

export function launchHostStarted(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    if (error instanceof LaunchHostStarted) return true;
    error = error.cause;
  }
  return false;
}
