import { runRunnerMode } from "@dispatch/runner-host/cli";
import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
await runRunnerMode(
  process.argv.slice(2),
  {
    build: { version: "1.7.28", revision: "fixture" },
    packageVersion: "1.7.28",
    gitSha: "fixture",
  },
  () => false,
  EMBEDDING
);
