import assert from "node:assert/strict";
import test from "node:test";
import { macosBuildNumber } from "./macos-build-number.mjs";

test("1.x retains shipped numbering; each major >=2 owns its own range", () => {
  assert.equal(macosBuildNumber("1.8.3", "47595555601", "1"), "47595555601.1");
  for (const version of ["2.0.0", "2.8.3"]) {
    assert.equal(
      macosBuildNumber(version, "47545232204", "1"),
      "1047545232204.1"
    );
  }
  assert.equal(
    macosBuildNumber("3.0.0", "47545232204", "1"),
    "2047545232204.1"
  );
  assert.equal(
    macosBuildNumber("2.0.0", "999999999999", "12"),
    "1999999999999.12"
  );
});

test("rejects malformed inputs and components Sparkle cannot order exactly", () => {
  for (const version of [
    "dev",
    "v2.0.0",
    "0.1.0",
    "2.0",
    "2.0.0-beta.0",
    // The v2 beta channel is closed; release builds are plain X.Y.Z.
    "2.0.0-beta.21",
  ])
    assert.throws(() => macosBuildNumber(version, "1", "1"));
  for (const value of [
    undefined,
    "0",
    "-1",
    "01",
    "1.2",
    "1e3",
    "9223372036854775808",
  ])
    for (const args of [
      [value, "1"],
      ["1", value],
    ])
      assert.throws(() => macosBuildNumber("2.0.0", ...args));
  assert.throws(() => macosBuildNumber("2.0.0", "9223372036854775807", "1"));
  // A run id past the per-major range would collide with the next major.
  assert.throws(() => macosBuildNumber("2.0.0", "1000000000000", "1"));
  assert.throws(() => macosBuildNumber("1.8.3", "1000000000000", "1"));
});
