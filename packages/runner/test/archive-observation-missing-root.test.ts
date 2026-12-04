import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { workspaceWorkload } from "../src/workload/agents/checkout-worker.js";
it("distinguishes a gone checkout root from a failed Git read at an existing root", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "observe-root-"))
  );
  const worktree = path.join(root, "worktree");
  await mkdir(worktree);
  try {
    await expect(workspaceWorkload.observe(worktree)).rejects.toThrow();
    await rm(worktree, { recursive: true });
    expect(await workspaceWorkload.observe(worktree)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
