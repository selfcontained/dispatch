import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

// The Codex token harvester resolves its rollout directory from `CODEX_HOME`,
// falling back to the host's real `~/.codex` (see src/agents/codex-sessions.ts).
// Any test that harvests a codex agent — including the fire-and-forget harvest
// `stopAgent` kicks off, which no per-test override can wrap — then recursively
// walks that directory and reads the head of every rollout file. On a machine
// that actually uses Codex that is gigabytes of I/O per run, and the self-hosted
// CI runner is such a machine. Point the whole suite at an empty directory so no
// test ever reads the host's CLI history.
//
// `mkdtempSync` rather than a fixed name: it creates a fresh 0700 directory with
// a random suffix, so it can never reuse a stale tree, adopt a planted
// `sessions` directory, or follow a pre-existing symlink the way
// `mkdirSync(fixedName, { recursive: true })` silently would. Removed on exit;
// concurrent runs each get their own.
const codexHome = mkdtempSync(
  path.join(os.tmpdir(), "dispatch-server-vitest-codex-")
);
process.on("exit", () => {
  rmSync(codexHome, { recursive: true, force: true });
});

// `loadConfig()` resolves the files root (and diagnostics, release stores, TLS
// material, the server dir) from `DISPATCH_STATE_DIR`, falling back to the real
// `~/.dispatch` (see src/state-dir.ts). Route tests that create agents through
// a config built from it were mkdir-ing `<state>/files/<agent id>` in the
// machine's real install directory on every run (~220 empty directories per
// full run). Point the whole suite at a per-run temp state dir so no test can
// write to the real home.
const stateDir = mkdtempSync(
  path.join(os.tmpdir(), "dispatch-server-vitest-state-")
);
process.on("exit", () => {
  rmSync(stateDir, { recursive: true, force: true });
});

export default defineConfig({
  test: {
    reporters: process.env.CI
      ? ["default", "../../scripts/test-support/slow-tests-reporter.mjs"]
      : ["default"],
    globals: true,
    globalSetup: ["./test/helpers/database-templates.ts"],
    setupFiles: [
      "../../scripts/test-support/isolated-git.mjs",
      "./test/setup-isolated-state.ts",
    ],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      CODEX_HOME: codexHome,
      DISPATCH_STATE_DIR: stateDir,
    },
    include: ["test/**/*.test.ts"],
    exclude: [
      "**/*.native.test.ts",
      "**/node_modules/**",
      "**/.claude/**",
      // Legacy non-vitest test
      "test/stream-process.test.ts",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "json-summary", "lcov"],
    },
  },
});
