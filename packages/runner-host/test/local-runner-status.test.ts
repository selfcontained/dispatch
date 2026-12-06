import { expect, it } from "vitest";
import {
  createLocalRunnerStatus,
  localRunnerFailure,
} from "../src/runners/local-status.js";

it("keeps the failure visible during retries until a fresh answer, then recovers", () => {
  const status = createLocalRunnerStatus();
  expect(status.current).toEqual({ state: "starting" });
  status.failed(
    new Error(
      "Runtime directory /private/user/secret is not private to this user"
    )
  );
  expect(status.current).toEqual({
    state: "failed",
    reason: "Runtime permissions or ownership are unsafe",
  });
  status.starting();
  expect(status.current.state).toBe("failed");
  status.ready();
  expect(status.current).toEqual({ state: "ready" });
});

it.each([
  [{ reason: "locked", message: "private path" }, "Runner state is in use"],
  [{ message: "spawn ENOENT /private/path" }, "Runner executable is missing"],
  [{ message: "EADDRINUSE /private/socket" }, "Runner socket is in use"],
  [{ reason: "mismatch" }, "Runner build does not match"],
  [{ reason: "timeout" }, "Runner startup timed out"],
  [
    new Error("\u001b[31mtoken=secret /Users/private"),
    "Runner could not start; check server logs",
  ],
])("sanitizes a startup error without exposing stderr", (error, reason) => {
  expect(localRunnerFailure(error)).toBe(reason);
});
