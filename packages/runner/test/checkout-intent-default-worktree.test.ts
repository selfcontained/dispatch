import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it, expect } from "vitest";
import { listLocalRemoteBranches } from "../src/workload/agents/local-workspace-probes.js";
import { createGitWorktree } from "../src/workload/shared/git/worktree.js";
function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Tester",
      "-c",
      "user.email=test@example.test",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();
}
it.each([
  { branch: "main", originHead: true },
  { branch: "trunk", originHead: true },
  { branch: "main", originHead: false },
])(
  "uses $branch for both placements (origin/HEAD present: $originHead)",
  async ({ branch, originHead }) => {
    const root = await mkdtemp(path.join(tmpdir(), "dispatch-default-base-"));
    try {
      git(root, "init", "-b", branch, "origin");
      const origin = path.join(root, "origin");
      git(origin, "commit", "--allow-empty", "-m", "initial");
      git(root, "clone", origin, "clone");
      const cwd = path.join(root, "clone");
      if (!originHead)
        git(cwd, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
      if (branch !== "main") git(cwd, "branch", "main");

      await expect(listLocalRemoteBranches(cwd)).resolves.toEqual({
        branches: [branch],
      });
      const base = branch;
      const worktreePath = path.join(root, "worktree");
      await createGitWorktree({
        cwd,
        name: " A new agent! ",
        worktreePath,
        branchName: "agt_example/a-new-agent",
        createNewBranch: true,
        baseBranch: base,
      });
      await writeFile(path.join(worktreePath, "source.txt"), "feature\n");
      git(worktreePath, "add", "source.txt");
      git(worktreePath, "commit", "-m", "feature");

      expect(git(worktreePath, "branch", "--show-current")).toBe(
        "agt_example/a-new-agent"
      );
      expect(git(worktreePath, "rev-parse", "HEAD^")).toBe(
        git(cwd, "rev-parse", `origin/${branch}`)
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
