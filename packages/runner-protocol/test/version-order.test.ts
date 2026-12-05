import { expect, it } from "vitest";

import { compareVersions } from "../src/engine-options.js";

const ascending = [
  "1.8.164",
  "2.0.0-alpha",
  "2.0.0-alpha.1",
  "2.0.0-beta.1",
  "2.0.0-beta.2",
  "2.0.0-beta.9",
  "2.0.0-beta.10",
  "2.0.0-rc.1",
  "2.0.0",
  "2.0.1",
  "10.0.0",
];

it("orders engine versions by SemVer precedence, prereleases below their release", () => {
  for (const [i, left] of ascending.entries())
    for (const [j, right] of ascending.entries())
      expect(
        Math.sign(compareVersions(left, right)),
        `${left} vs ${right}`
      ).toBe(Math.sign(i - j));
});

it("reads versions out of CLI output and tolerates short or prefixed forms", () => {
  expect(compareVersions("1.0.43 (Claude Code)", "1.0.42")).toBe(1);
  expect(compareVersions("codex-cli 0.36.0-alpha.2", "0.36.0")).toBe(-1);
  expect(compareVersions("v1.5", "1.5.0")).toBe(0);
  expect(compareVersions("1.5.0+build.7", "1.5.0")).toBe(0);
  expect(compareVersions(null, "1.0.0")).toBe(-1);
  expect(compareVersions("1.0.0", null)).toBe(1);
  expect(compareVersions(null, null)).toBe(0);
});
