import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

// Moved suites retain their isolated CLI history; never inspect the developer's rollouts.
const codexHome = mkdtempSync(path.join(os.tmpdir(), "runner-tests-codex-"));
process.on("exit", () => rmSync(codexHome, { recursive: true, force: true }));

export default defineConfig({
  test: {
    env: { CODEX_HOME: codexHome },
    setupFiles: [
      "../../scripts/test-support/isolated-git.mjs",
      "./test/setup.ts",
    ],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
  },
});
