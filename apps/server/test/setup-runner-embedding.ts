/** Configure the same embedding as app startup through the public CLI facade.
 * An empty argv initializes composition without selecting a runner mode. */
import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
import { runRunnerMode } from "@dispatch/runner-host/cli";
import { fixtureAssets } from "./fixtures/public-runner-config.js";

await runRunnerMode([], fixtureAssets, () => false, EMBEDDING);
