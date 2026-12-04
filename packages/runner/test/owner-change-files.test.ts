import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  rename,
  unlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectCheckoutFiles } from "../src/workload/shared/git/checkout-change-files.js";
import { createCommandRunner } from "@dispatch/runner-utils/shared/lib/run-command";
const runCommand = createCommandRunner(false);
const temporary: string[] = [];
async function workspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), "dispatch-owners-"));
  temporary.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(
    temporary
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true }))
  );
});
it("collects committed, staged, unstaged, untracked, deleted and both renamed paths from real git", async () => {
  const root = await workspace();
  const git = (args: string[]) => runCommand("git", args, { cwd: root });
  await git(["init", "-b", "main"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "user.email", "test@example.com"]);
  for (const file of ["old.ts", "unstaged.ts", "staged.ts", "deleted.ts"])
    await writeFile(path.join(root, file), "base");
  await git(["add", "."]);
  await git(["commit", "-m", "base"]);
  await rename(path.join(root, "old.ts"), path.join(root, "new.ts"));
  await git(["add", "."]);
  await git(["commit", "-m", "rename"]);
  await writeFile(path.join(root, "staged.ts"), "staged");
  await git(["add", "staged.ts"]);
  await writeFile(path.join(root, "unstaged.ts"), "unstaged");
  await unlink(path.join(root, "deleted.ts"));
  await writeFile(path.join(root, " leading space.ts"), "new");
  await git(["add", " leading space.ts"]);
  await writeFile(path.join(root, "line\nbreak.ts"), "new");
  expect(await collectCheckoutFiles(root, "HEAD~1", runCommand)).toEqual([
    " leading space.ts",
    "deleted.ts",
    "line\nbreak.ts",
    "new.ts",
    "old.ts",
    "staged.ts",
    "unstaged.ts",
  ]);
  await expect(
    collectCheckoutFiles(root, "missing-base", runCommand)
  ).rejects.toThrow("Command failed");
});
it("includes opposing index edits and tracked whitespace-prefixed working edits", async () => {
  const root = await workspace();
  const git = (args: string[]) => runCommand("git", args, { cwd: root });
  await git(["init", "-b", "main"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "user.email", "test@example.com"]);
  await writeFile(path.join(root, "staged.ts"), "base");
  await writeFile(path.join(root, " leading.ts"), "base");
  await git(["add", "."]);
  await git(["commit", "-m", "base"]);
  await writeFile(path.join(root, "staged.ts"), "index change");
  await git(["add", "staged.ts"]);
  await writeFile(path.join(root, "staged.ts"), "base");
  await writeFile(path.join(root, " leading.ts"), "working change");
  const files = await collectCheckoutFiles(root, "HEAD", runCommand);
  expect(files).toEqual([" leading.ts", "staged.ts"]);
});
