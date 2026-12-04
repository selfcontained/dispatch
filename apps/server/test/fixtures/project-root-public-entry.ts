import { runRunnerMode } from "@dispatch/runner-host/cli";
import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
import { fixtureAssets } from "./public-runner-config.js";
const [cwd, ...argv] = process.argv.slice(2);
process.chdir(cwd!);
await runRunnerMode(argv, fixtureAssets, () => false, EMBEDDING);
