import { expect, it } from "vitest";
import { gitContextFrom } from "../src/workload/agents/git-context-value.js";
it("preserves checkout context fields and basename behavior", () => {
  for (const [worktreePath, worktreeName, isWorktree] of [
    ["/repo", "repo", false],
    ["/repo/worktree", "worktree", true],
    ["/repo/worktree/", "worktree", true],
    ["/", "", true],
  ] as const) {
    expect(
      gitContextFrom({
        repoRoot: "/repo",
        branch: "feature",
        worktreePath,
        repoIconPath: null,
      })
    ).toEqual({
      repoRoot: "/repo",
      branch: "feature",
      worktreePath,
      worktreeName,
      isWorktree,
      repoIconPath: null,
    });
  }
});
