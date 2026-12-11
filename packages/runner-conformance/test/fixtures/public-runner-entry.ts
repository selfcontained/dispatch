import { runRunnerMode } from "@dispatch/runner-host/cli";
import { NEUTRAL_EMBEDDING } from "@dispatch/runner-protocol/embedding";
await runRunnerMode(
  process.argv.slice(2),
  {
    build: { version: "1.0.0-fixture", revision: "a".repeat(40) },
    packageVersion: "1.0.0-fixture",
    gitSha: "a".repeat(40),
  },
  () => false,
  NEUTRAL_EMBEDDING
);
