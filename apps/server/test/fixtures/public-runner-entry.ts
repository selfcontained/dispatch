/** Black-box fixture: configure its environment, then use the production public entry. */
import { preparePublicRunnerEnvironment } from "./public-runner-environment.js";
import { readFile } from "node:fs/promises";
import {
  fixtureAssets,
  type PublicRunnerConfiguration,
} from "./public-runner-config.js";
const [configurationPath, ...argv] = process.argv.slice(2);
const configuration = JSON.parse(
  await readFile(configurationPath!, "utf8")
) as PublicRunnerConfiguration;
Object.assign(
  process.env,
  configuration.env.DISPATCH_TEST_RUNNER_ENVIRONMENT === "1"
    ? configuration.env
    : await preparePublicRunnerEnvironment({
        ...configuration.env,
        ...(process.env.RUNNER_LOCAL_LAUNCH &&
          !configuration.env.RUNNER_LOCAL_LAUNCH && {
            RUNNER_LOCAL_LAUNCH: process.env.RUNNER_LOCAL_LAUNCH,
          }),
      })
);
if (configuration.cwd) process.chdir(configuration.cwd);
if (configuration.providerOrigin) {
  const original = globalThis.fetch.bind(globalThis);
  const origin = configuration.providerOrigin;
  globalThis.fetch = ((
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ) => {
    const source = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url
    );
    if (!["chatgpt.com", "api.anthropic.com"].includes(source.hostname))
      throw new Error(`Unexpected fixture outbound fetch: ${source.origin}`);
    const target = new URL(source.pathname + source.search, origin);
    return original(
      input instanceof Request ? new Request(target.href, input) : target,
      init
    );
  }) as typeof fetch;
}
const { runRunnerMode } = await import("@dispatch/runner-host/cli");
const { EMBEDDING } = await import("@dispatch/runner-protocol/distribution");
const { shouldSkipAutomaticMacPathProbe } =
  await import("../../src/shared/mac-path-privacy.js");
await runRunnerMode(
  argv,
  configuration.build
    ? {
        build: configuration.build,
        packageVersion: configuration.build.version,
        gitSha: configuration.build.revision ?? "",
      }
    : fixtureAssets,
  shouldSkipAutomaticMacPathProbe,
  EMBEDDING
);
