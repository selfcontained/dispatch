import { describe, expect, it } from "vitest";
import {
  WORKTREE_LOCAL_CONFIG_FILES,
  assertTopLevelFileName,
} from "../src/agents/worktree-local-config-files.js";
describe("WORKTREE_LOCAL_CONFIG_FILES", () => {
  it("keeps .env and stays clear of the names deliberately rejected", () => {
    expect(WORKTREE_LOCAL_CONFIG_FILES).toContain(".env");
    // Copying .envrc fixes nothing until direnv approves the new worktree,
    // and a permission allowlist would widen what a restricted launch can do.
    expect(WORKTREE_LOCAL_CONFIG_FILES).not.toContain(".envrc");
    expect(WORKTREE_LOCAL_CONFIG_FILES).not.toContain(
      ".claude/settings.local.json"
    );
  });
});

describe("assertTopLevelFileName", () => {
  it("accepts every name the module ships", () => {
    for (const name of WORKTREE_LOCAL_CONFIG_FILES) {
      expect(assertTopLevelFileName(name)).toBe(name);
    }
  });

  it.each([
    // Anything bash would expand but `fs` would look up literally (or the
    // reverse) is how the two launch paths drift apart.
    ".env.*.local",
    "*.auto.tfvars",
    "config/master.key",
    "config/",
    "/etc/passwd",
    "../outside/.env",
    "",
    ".",
    "..",
    ".env;rm -rf /",
    ".env$(id)",
    ".env with space",
  ])("rejects %j", (name) => {
    expect(() => assertTopLevelFileName(name)).toThrow(
      /Unsafe worktree local-config filename/
    );
  });
});
