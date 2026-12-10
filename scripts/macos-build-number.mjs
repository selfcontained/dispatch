#!/usr/bin/env node
import { pathToFileURL } from "node:url";

// Each major owns its own build range, starting at (major - 1) * this offset and
// independent of beta/final or feed. The appcast sets each item's
// sparkle:minimumAutoupdateVersion to its range start, so Sparkle never
// auto-installs across a major (scripts/macos_appcast.py MAJOR_BUILD_OFFSET).
export const MAJOR_BUILD_OFFSET = 1_000_000_000_000n;
const MAX_COMPONENT = 9_223_372_036_854_775_807n;

export function macosBuildNumber(version, runId, attempt) {
  if (!/^[1-9]\d*\.\d+\.\d+(?:-beta\.[1-9]\d*)?$/.test(version))
    throw new Error("Expected a release version X.Y.Z or X.Y.Z-beta.N");
  const positive = (value) => {
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value))
      throw new Error("Run ID and attempt must be positive integer strings");
    const number = BigInt(value);
    if (number > MAX_COMPONENT)
      throw new Error("Sparkle component exceeds Int64");
    return number;
  };
  const run = positive(runId);
  const retry = positive(attempt);
  // A run id past the offset would land in the next major's range.
  if (run >= MAJOR_BUILD_OFFSET)
    throw new Error("Run ID exceeds the per-major build range");
  const build = run + (BigInt(version.split(".")[0]) - 1n) * MAJOR_BUILD_OFFSET;
  if (build > MAX_COMPONENT) throw new Error("Sparkle component exceeds Int64");
  return `${build}.${retry}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(macosBuildNumber(...process.argv.slice(2)));
