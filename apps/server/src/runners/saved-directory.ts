import path from "node:path";
import {
  displayPath,
  RunnerCallError,
  type Placement,
} from "@dispatch/runner-protocol/contract";
import {
  RunnerUnavailable,
  runnerDirectory,
  type CheckoutCommandRunners,
} from "./host.js";

/** Absolute stored folders need no host context; home and cwd stay runner-owned. */
export async function resolveSavedDirectory(
  input: string,
  placement: Placement,
  runners: CheckoutCommandRunners
): Promise<string> {
  if (path.posix.isAbsolute(input)) return path.posix.resolve(input);
  try {
    return displayPath(
      (
        await runnerDirectory(runners)
          .for(placement)
          .call("path.resolve", { path: input, absolute: true, git: false })
      ).resolvedPath
    );
  } catch (error) {
    if (
      error instanceof RunnerUnavailable ||
      (error instanceof RunnerCallError &&
        (error.code === "unavailable" || error.code === "timeout"))
    )
      throw new Error(
        "Runner offline. Use a full path or try again when it reconnects."
      );
    throw error;
  }
}
