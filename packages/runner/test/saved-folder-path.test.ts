import { displayPath } from "@dispatch/runner-protocol/contract";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolvePath } from "../src/workload/agents/workspace.js";

afterEach(() => vi.unstubAllEnvs());
it("anchors saved folders and expands home on the runner", async () => {
  vi.stubEnv("HOME", "/runner-home-for-path-test");
  expect(
    (
      await resolvePath("~/work", async () => "", {
        absolute: true,
        git: false,
      })
    ).resolvedPath
  ).toBe("/runner-home-for-path-test/work");
  expect(
    (
      await resolvePath("missing-saved-folder", async () => "", {
        absolute: true,
        git: false,
      })
    ).resolvedPath
  ).toBe(path.resolve("missing-saved-folder"));
});
it("preserves launch validation's relative path spelling without saved-folder normalization", async () => {
  expect(
    (await resolvePath("relative-launch", async () => "", { git: false }))
      .resolvedPath
  ).toBe("relative-launch");
});

const savedInputs = [
  "~",
  "~/work/../space name/",
  "relative/../folder",
  "../up",
  "/tmp/a//b/../c/",
  "/tmp/unicode-é",
  "/",
  "/tmp/backslash\\",
];
it.each(savedInputs)(
  "preserves main's saved-folder normalization bytes for %j",
  async (input) => {
    // Main's frozen formula: expand ~ with os.homedir, then path.resolve.
    const expanded =
      input === "~"
        ? os.homedir()
        : input.startsWith("~/")
          ? path.join(os.homedir(), input.slice(2))
          : input;
    const mainStored = path.resolve(expanded);
    const result = await resolvePath(input, async () => "", {
      absolute: true,
      git: false,
    });
    expect(Buffer.from(displayPath(result.resolvedPath))).toEqual(
      Buffer.from(mainStored)
    );
  }
);
it("uses the runner account home fallback when HOME is absent, as main did", async () => {
  vi.stubEnv("HOME", undefined);
  expect(
    (
      await resolvePath("~/saved", async () => "", {
        absolute: true,
        git: false,
      })
    ).resolvedPath
  ).toBe(path.resolve(os.homedir(), "saved"));
});
