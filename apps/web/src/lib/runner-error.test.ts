import { afterEach, expect, it, vi } from "vitest";
import { runnerError } from "./runner-error";

afterEach(() => vi.restoreAllMocks());

it("keeps transport details in the console and returns plain copy", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const error = new Error("RPC failed: private-host:1234");
  expect(runnerError(error, "Sign-in failed")).toBe("Sign-in failed");
  expect(log).toHaveBeenCalledWith("Runner request failed", error);
  runnerError(error, "Sign-in failed");
  expect(log).toHaveBeenCalledTimes(1);
});
