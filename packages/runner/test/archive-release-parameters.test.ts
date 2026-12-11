import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
const { cleanup } = vi.hoisted(() => ({ cleanup: vi.fn(async () => ({})) }));
vi.mock("../src/workload/shared/git/worktree.js", async () => ({
  ...(await vi.importActual<
    typeof import("../src/workload/shared/git/worktree.js")
  >("../src/workload/shared/git/worktree.js")),
  cleanupGitWorktree: cleanup,
}));
import { workspaceWorkload } from "../src/workload/agents/checkout-worker.js";
it.each([true, false])(
  "forwards deleteBranch=%s and forces an authorized worktree release",
  async (deleteBranch) => {
    const root = await mkdtemp(
      path.join(tmpdir(), "archive-release-parameters-")
    );
    const cwd = path.join(root, "worktree");
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        stdio: "pipe",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "test",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "test",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      });
    try {
      git("init", "-b", "main", "repo");
      git(
        "-C",
        path.join(root, "repo"),
        "commit",
        "--allow-empty",
        "-m",
        "fixture"
      );
      git(
        "-C",
        path.join(root, "repo"),
        "worktree",
        "add",
        "-b",
        "feature",
        cwd
      );
      cleanup.mockClear();
      expect(
        await workspaceWorkload.release(
          "session",
          { path: cwd },
          { deleteBranch, originalBranch: "feature" }
        )
      ).toBe(true);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(
        { cwd, force: true, deleteBranch, originalBranch: "feature" },
        expect.any(Function)
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
