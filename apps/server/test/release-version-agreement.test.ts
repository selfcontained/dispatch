import { compareRunnerVersions } from "@dispatch/runner-protocol/update-format";
import {
  betaReleaseTag,
  compareReleaseTags,
  plainReleaseTag,
} from "@dispatch/shared";
import { describe, expect, it } from "vitest";

// The web ranks versions with the shared comparison; runners and the update
// coordinator use the runner protocol's. They must never disagree.
const VERSIONS = [
  "1.7.42",
  "1.8.0",
  "1.8.2",
  "1.8.10",
  "1.9.0",
  "1.10.0",
  "2.0.0-beta.0",
  "2.0.0-beta.1",
  "2.0.0-beta.2",
  "2.0.0-beta.9",
  "2.0.0-beta.10",
  "2.0.0-beta.11",
  "2.0.0-beta.100",
  "2.0.0",
  "2.0.1-beta.1",
  "2.0.1",
  "2.1.0-beta.3",
  "2.1.0",
  "10.0.0-beta.2",
  "10.0.0",
];

describe("shared release tag ordering", () => {
  it("agrees with the runner protocol for every pair of plain and beta versions", () => {
    for (const left of VERSIONS)
      for (const right of VERSIONS)
        expect(
          compareReleaseTags(`v${left}`, `v${right}`),
          `${left} vs ${right}`
        ).toBe(compareRunnerVersions(left, right));
  });

  it("orders the cases that matter for the v2 channel", () => {
    expect(compareReleaseTags("v2.0.0-beta.9", "v2.0.0-beta.10")).toBe(-1);
    expect(compareReleaseTags("v2.0.0-beta.10", "v2.0.0")).toBe(-1);
    expect(compareReleaseTags("v2.0.0", "v2.0.0-beta.10")).toBe(1);
    expect(compareReleaseTags("v1.8.2", "v2.0.0-beta.1")).toBe(-1);
    expect(compareReleaseTags("v2.0.0-beta.3", "v2.0.0-beta.3")).toBe(0);
    // The table is already in precedence order.
    const sorted = [...VERSIONS].sort((a, b) =>
      compareReleaseTags(`v${a}`, `v${b}`)
    );
    expect(sorted).toEqual(VERSIONS);
  });

  it("accepts exactly the plain and numbered beta shapes", () => {
    for (const version of VERSIONS) {
      const tag = `v${version}`;
      expect(plainReleaseTag.test(tag) || betaReleaseTag.test(tag), tag).toBe(
        true
      );
    }
    for (const tag of [
      "2.0.0",
      "v2.0",
      "v2.0.0-rc.1",
      "v2.0.0-beta",
      "v2.0.0-beta.01",
      "v2.0.0-beta.1.2",
      "v2.0.0+build",
    ]) {
      expect(plainReleaseTag.test(tag) || betaReleaseTag.test(tag), tag).toBe(
        false
      );
      expect(() => compareReleaseTags(tag, "v2.0.0"), tag).toThrow(
        "Invalid release tag"
      );
    }
  });
});
