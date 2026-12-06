export type LocalRunnerStatus =
  | { state: "starting" }
  | { state: "ready" }
  | { state: "failed"; reason: string };

/** Public health never copies a child's stderr, paths, credentials or ANSI text. */
export function localRunnerFailure(error: unknown): string {
  const value = error as { reason?: string; message?: string } | undefined;
  const message = value?.message ?? "";
  if (/not private|permissions|EACCES|EPERM/i.test(message))
    return "Runtime permissions or ownership are unsafe";
  if (value?.reason === "locked") return "Runner state is in use";
  if (/ENOENT|not found/i.test(message)) return "Runner executable is missing";
  if (/EADDRINUSE|socket.*in use/i.test(message))
    return "Runner socket is in use";
  if (value?.reason === "mismatch") return "Runner build does not match";
  if (value?.reason === "timeout") return "Runner startup timed out";
  return "Runner could not start; check server logs";
}

export function createLocalRunnerStatus() {
  let value: LocalRunnerStatus = { state: "starting" };
  return {
    get current() {
      return value;
    },
    starting() {
      // A retry is still a failure until the runner answers again.
      if (value.state !== "failed") value = { state: "starting" };
    },
    failed(error: unknown) {
      value = { state: "failed", reason: localRunnerFailure(error) };
    },
    ready() {
      value = { state: "ready" };
    },
  };
}
