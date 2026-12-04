import {
  packageVersion,
  gitSha,
  buildRevision,
} from "./generated/runtime-assets.js";
import { dispatchRunnerMode } from "./program.js";
import { shouldSkipAutomaticMacPathProbe } from "./platform/posix-user/mac-path-privacy.js";
import { EMBEDDING } from "@dispatch/runner-protocol/distribution";

export const assets = {
  build: { version: packageVersion, revision: buildRevision },
  packageVersion,
  gitSha,
};
if (
  import.meta.main &&
  !(await dispatchRunnerMode(
    process.argv.slice(2),
    assets,
    shouldSkipAutomaticMacPathProbe,
    EMBEDDING
  ))
) {
  process.stderr.write(`Unknown runner mode: ${process.argv[2] ?? "(none)"}\n`);
  process.exitCode = 2;
}
