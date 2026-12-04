import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { inspectCheckout } from "../src/workload/agents/checkout-inspection.js";
import * as baseRefHelpers from "../src/workload/shared/git/base-ref.js";
let root: string, repo: string, checkout: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "checkout-inspection-base-"));
  repo = path.join(root, "repo");
  checkout = path.join(root, "checkout");
  mkdirSync(repo);
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  git(repo, "init", "-b", "main");
  git(repo, "commit", "--allow-empty", "-m", "base");
  git(repo, "worktree", "add", "-b", "feature", checkout);
  git(repo, "remote", "add", "origin", repo);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
it("refuses an inspection with no resolvable base", async () => {
  git(checkout, "fetch", "origin", "main");
  vi.spyOn(baseRefHelpers, "resolveBaseRef").mockResolvedValue(null);
  await expect(
    inspectCheckout(checkout, { kind: "changes", baseBranch: "unlisted" })
  ).rejects.toThrow("Could not resolve checkout base");
});
it("consults recorded runner bases only when permitted", async () => {
  git(repo, "branch", "trunk");
  git(checkout, "fetch", "origin", "trunk");
  git(checkout, "config", "branch.feature.runnerReviewBase", "trunk");
  const query = { kind: "changes", baseBranch: null } as const;
  expect(await inspectCheckout(checkout, query)).toMatchObject({
    baseRef: "origin/trunk",
  });
  expect(
    await inspectCheckout(checkout, query, { recordedBase: false })
  ).toMatchObject({ baseRef: "origin/main" });
});
