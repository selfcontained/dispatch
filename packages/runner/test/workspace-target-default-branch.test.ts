import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { detectDefaultBranch } from "../src/workload/shared/git/default-branch.js";
it("prefers origin/HEAD for the default branch", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "default-branch-"));
  const repo = path.join(root, "repo"),
    clone = path.join(root, "clone"),
    plain = path.join(root, "plain");
  const git = (...args: string[]) =>
    execFileSync("git", args, { stdio: "ignore" });
  try {
    await mkdir(plain);
    git("init", "-q", "-b", "fix/thing", repo);
    git(
      "-C",
      repo,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=Test",
      "commit",
      "--allow-empty",
      "-qm",
      "initial"
    );
    git("clone", "-q", repo, clone);
    await expect(detectDefaultBranch(clone)).resolves.toBe("fix/thing");
    await expect(detectDefaultBranch(plain)).resolves.toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
