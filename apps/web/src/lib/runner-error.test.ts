// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { agentConfigError, runnerError } from "./runner-error";

afterEach(() => vi.restoreAllMocks());

it("keeps transport details in the console and returns plain copy", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const error = new Error("RPC failed: private-host:1234");
  expect(runnerError(error, "Sign-in failed")).toBe("Sign-in failed");
  expect(log).toHaveBeenCalledWith("Runner request failed", error);
  runnerError(error, "Sign-in failed");
  expect(log).toHaveBeenCalledTimes(1);
});

it.each([
  [400, "Choose another model or effort"],
  [409, "Settings locked until the turn ends"],
  [404, "Agent unavailable"],
  [502, "Couldn’t change model or effort"],
] as const)("gives actionable config copy for HTTP %s", (status, message) => {
  expect(agentConfigError(new ApiError(status, "private diagnostic"))).toBe(
    message
  );
});
