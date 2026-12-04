import { listLocalRemoteBranches } from "../src/workload/agents/local-workspace-probes.js";
import * as commands from "../src/workload/shared/lib/run-command.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function expectedBranches(base: string, count: number) {
  return {
    branches: [
      base,
      ...Array.from({ length: count }, (_, i) => `topic-${i}`),
    ].sort((a, b) => a.localeCompare(b)),
  };
}
function repository(defaultBranch: string, count: number, detached = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), "launch-branches-"));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.com",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.com",
      },
    }).trim();
  git("init", "-b", defaultBranch);
  writeFileSync(path.join(root, "file"), "fixture");
  git("add", "file");
  git("commit", "-m", "fixture");
  const head = git("rev-parse", "HEAD");
  execFileSync("git", ["update-ref", "--stdin"], {
    cwd: root,
    input: Array.from(
      { length: count },
      (_, i) => `create refs/heads/topic-${i} ${head}\n`
    ).join(""),
  });
  git("remote", "add", "origin", root);
  if (detached) git("checkout", "--detach");
  return root;
}
it.each([
  ["main", 2, false],
  ["master", 2, false],
  ["develop", 2, false],
  ["develop", 150, false],
  ["develop", 2, true],
] as const)(
  "pins main's branch response for %s with %i heads (detached=%s)",
  async (base, count, detached) => {
    const root = repository(base, count, detached);
    const command = vi.spyOn(commands, "runCommand");
    const expected = await listLocalRemoteBranches(root);
    expect(expected).toEqual(expectedBranches(base, count));
    expect(expected.branches).toHaveLength(count + 1);
    expect(command).toHaveBeenCalledWith(
      "git",
      ["-C", root, "ls-remote", "--heads", "origin"],
      { timeoutMs: 15000 }
    );
  }
);
