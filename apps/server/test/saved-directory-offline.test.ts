import { expect, it } from "vitest";
import { resolveSavedDirectory } from "../src/runners/saved-directory.js";
import {
  RunnerUnavailable,
  defaultRunnerPlacement,
} from "../src/runners/host.js";
import "./setup-runner-identity.js";

it.each([
  ["/tmp/a//b/../space name/", "/tmp/a/space name"],
  ["/", "/"],
  ["/tmp/unicode-é", "/tmp/unicode-é"],
])(
  "normalizes absolute saved folder %j while its runner is unavailable",
  async (input, expected) => {
    const runners = {
      child() {
        throw new Error("must not contact an offline runner");
      },
    };
    expect(
      await resolveSavedDirectory(input, defaultRunnerPlacement(), runners)
    ).toBe(expected);
  }
);

it.each(["~", "~/work", "relative/work"])(
  "explains offline resolution for %j without leaking the runner error",
  async (input) => {
    const runners = {
      child() {
        throw new RunnerUnavailable("private transport detail");
      },
    };
    await expect(
      resolveSavedDirectory(input, defaultRunnerPlacement(), runners)
    ).rejects.toThrow(
      "Runner offline. Use a full path or try again when it reconnects."
    );
  }
);
