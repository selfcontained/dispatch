/** App harness entry uses the host's public CLI. Native fault injection lives in conformance. */
import { preparePublicRunnerEnvironment } from "./public-runner-environment.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { embeddedBuild } from "../../src/agents/build-identity.js";
import { shouldSkipAutomaticMacPathProbe } from "../../src/shared/mac-path-privacy.js";
import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
const home = await mkdtemp("/tmp/app-cli-home-g-");
process.env.HOME = home;
process.env.CODEX_HOME = join(home, ".codex");
Object.assign(
  process.env,
  await preparePublicRunnerEnvironment(
    Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string"
      )
    )
  )
);
try {
  const { runRunnerMode } = await import("@dispatch/runner-host/cli");
  await runRunnerMode(
    process.argv.slice(2),
    {
      build: embeddedBuild,
      packageVersion: embeddedBuild.version,
      gitSha: embeddedBuild.revision ?? "",
    },
    shouldSkipAutomaticMacPathProbe,
    EMBEDDING
  );
} finally {
  await rm(home, { recursive: true, force: true });
}
