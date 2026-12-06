#!/usr/bin/env node
import { pathToFileURL } from "node:url";

// Reserve a separate build range for major >= 2, independent of beta/final or feed.
export const V2_BUILD_OFFSET = 1_000_000_000_000n;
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
  const build =
    run + (BigInt(version.split(".")[0]) >= 2n ? V2_BUILD_OFFSET : 0n);
  if (build > MAX_COMPONENT) throw new Error("Sparkle component exceeds Int64");
  return `${build}.${retry}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(macosBuildNumber(...process.argv.slice(2)));
