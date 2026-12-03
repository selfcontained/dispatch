#!/usr/bin/env node
// Release-build check: the committed runner update keys and the Actions
// settings can sign this release. Run before tagging, never as a unit test:
// it fails until the production keys are provisioned.
import { productionRunnerUpdateKeys } from "../packages/runner-protocol/src/update-format.ts";
import { signingProblems, trustedKeyProblems } from "./runner-update-keys.mjs";

const args = process.argv.slice(2);
const keysOnly = args.length === 1 && args[0] === "--keys-only";
if (args.length && !keysOnly)
  throw new Error("Usage: check-runner-update-keys.mjs [--keys-only]");

const problems = keysOnly
  ? trustedKeyProblems(productionRunnerUpdateKeys)
  : signingProblems(productionRunnerUpdateKeys, {
      keyId: process.env.RUNNER_UPDATE_SIGNING_KEY_ID,
      secretPresent: process.env.RUNNER_UPDATE_SIGNING_KEY_PRESENT === "true",
    });
if (problems.length) {
  for (const problem of problems) console.error(`error: ${problem}`);
  console.error(
    "Runner updates cannot be signed for this release. See docs/runner-update-signing.md."
  );
  process.exit(1);
}
console.log(
  `Runner update signing is configured: ${[...productionRunnerUpdateKeys.keys()].join(", ")} trusted${keysOnly ? "" : `, signing with ${process.env.RUNNER_UPDATE_SIGNING_KEY_ID}`}.`
);
