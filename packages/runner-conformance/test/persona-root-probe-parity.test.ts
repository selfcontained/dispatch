import { testCheckoutRunners } from "./helpers/checkout-runner.js";
import { checkoutWorkload } from "./helpers/checkout-workload.js";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as commands from "../../runner/src/workload/shared/lib/run-command.js";
import {
  resolveWorktreeRoot,
  resolveRepoRoot,
} from "../../runner/src/workload/shared/git/git-context.js";
import { runnerDirectory } from "../../runner-host/src/runners/directory.js";
import { controllerPlacement } from "../../runner-host/src/runners/placement.js";
import { pathFromWire } from "@dispatch/runner-protocol/contract";

it("pins the independent worktree probe when common-directory probing fails", async () => {
  const repo = "/virtual/repo";
  const command = vi
    .spyOn(commands, "runCommand")
    .mockImplementation(async (_bin, args) => {
      if (args.includes("--git-common-dir"))
        throw new Error("injected common directory failure");
      expect(args).toContain("--show-toplevel");
      return { stdout: repo, stderr: "", exitCode: 0 };
    });
  try {
    expect(await resolveWorktreeRoot(repo)).toBe(repo);
    expect(await resolveRepoRoot(repo).catch(() => null)).toBeNull();
    expect(
      await runnerDirectory(testCheckoutRunners())
        .for(controllerPlacement())
        .call("git.roots", { target: { path: pathFromWire(repo) } })
    ).toEqual({ repositoryRoot: null, checkoutRoot: null });
    expect(
      await checkoutWorkload.run(
        "git.roots",
        { directory: repo, request: { checkoutOnly: true } },
        {}
      )
    ).toEqual({ repositoryRoot: null, checkoutRoot: repo });
  } finally {
    command.mockRestore();
  }
});

it("pins main's independent root results for repository, worktree, plain and missing paths", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "persona-root-table-"))
  );
  const repo = join(root, "repo");
  const plain = join(root, "plain");
  await mkdir(repo);
  await mkdir(plain);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  try {
    git("init", "--quiet");
    await writeFile(join(repo, "seed"), "seed");
    git("add", ".");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "seed"
    );
    const worktree = join(root, "worktree");
    git("worktree", "add", "--quiet", "-b", "root-pin", worktree);
    for (const [cwd, repositoryRoot, checkoutRoot] of [
      [repo, repo, repo],
      [worktree, repo, worktree],
      [plain, null, null],
      [join(root, "missing"), null, null],
    ] as const) {
      expect(await resolveRepoRoot(cwd).catch(() => null)).toBe(repositoryRoot);
      expect(await resolveWorktreeRoot(cwd).catch(() => null)).toBe(
        checkoutRoot
      );
      expect(
        await runnerDirectory(testCheckoutRunners())
          .for(controllerPlacement())
          .call("git.roots", { target: { path: pathFromWire(cwd) } })
      ).toEqual({ repositoryRoot, checkoutRoot });
      const defaults = await checkoutWorkload.run(
        "git.roots",
        { directory: cwd, request: {} },
        {}
      );
      expect(JSON.stringify(defaults)).toBe(
        JSON.stringify({ checkoutRoot, repositoryRoot })
      );
      expect(
        await checkoutWorkload.run(
          "git.roots",
          { directory: cwd, request: { checkoutOnly: true } },
          {}
        )
      ).toEqual({ repositoryRoot: null, checkoutRoot });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
