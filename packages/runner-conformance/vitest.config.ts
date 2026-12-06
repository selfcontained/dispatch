import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";
const codexHome = mkdtempSync(
  path.join(os.tmpdir(), "runner-conformance-codex-")
);
process.on("exit", () => rmSync(codexHome, { recursive: true, force: true }));
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "**/*.native.test.ts"],
    reporters: process.env.CI
      ? ["default", "../../scripts/test-support/slow-tests-reporter.mjs"]
      : ["default"],
    setupFiles: [
      "../../scripts/test-support/isolated-git.mjs",
      "./test/setup.ts",
    ],
    env: { CODEX_HOME: codexHome },
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
