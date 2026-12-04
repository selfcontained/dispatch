/** Shared build identity for the test controller and its public CLI entry. */
export const fixtureAssets = {
  build: { version: "1.0.0-fixture", revision: "a".repeat(40) },
  packageVersion: "1.0.0-fixture",
  gitSha: "a".repeat(40),
};
export type PublicRunnerConfiguration = {
  env: Record<string, string>;
  providerOrigin?: string;
  cwd?: string;
  build?: { version: string; revision: string | null };
};
