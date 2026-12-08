import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NEUTRAL_EMBEDDING } from "@dispatch/runner-protocol/embedding";
import { runRunnerMode } from "../src/program.js";
import {
  reportLegacyToolMigration,
  runMaintenanceCli,
} from "../src/workload/agents/remote/update-tools-cli.js";
vi.mock("../src/workload/agents/remote/update-tools-cli.js", () => ({
  reportLegacyToolMigration: vi.fn(),
  reportStartupToolMigration: vi.fn(),
  runMaintenanceCli: vi.fn(),
}));
const assets = {
  build: { version: "2.0.0-beta.10", revision: "a".repeat(40) },
  packageVersion: "2.0.0-beta.10",
  gitSha: "a".repeat(12),
};
const run = (argv: string[]) =>
  runRunnerMode(argv, assets, () => false, NEUTRAL_EMBEDDING);
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(reportLegacyToolMigration).mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});
it.each([
  [["status"], "status"],
  [["runner", "status"], "status"],
  [["runner", "repair"], "repair"],
  [["runner-maintenance-repair"], "repair-locked"],
] as const)(
  "routes the public and old-wrapper argument form %j",
  async (argv, action) => {
    expect(await run([...argv])).toBe(true);
    expect(runMaintenanceCli).toHaveBeenCalledWith(action, assets.build);
  }
);
it.each([{ argv: [] }, { argv: ["--help"] }])(
  "lets an old wrapper with $argv print migration copy without starting other modes",
  async ({ argv }) => {
    expect(await run(argv)).toBe(true);
    expect(reportLegacyToolMigration).toHaveBeenCalledTimes(1);
    expect(runMaintenanceCli).not.toHaveBeenCalled();
  }
);
it("does not pollute an internal compatibility response with migration copy", async () => {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  expect(await run(["runner-update-compatibility"])).toBe(true);
  expect(reportLegacyToolMigration).not.toHaveBeenCalled();
  expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject(
    assets.build
  );
});
