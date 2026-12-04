import {
  startTestLocalRunner,
  type TestLocalRunner,
} from "./helpers/local-runner-child.js";
import { placementForRunner } from "../../../packages/runner-host/src/runners/placement.js";

/*
 * The comparison base a local agent's Changes and review read, pinned on real
 * repositories against the in-process rule it replaced: the repository's
 * default branch, else the checkout's current branch, else "main". The
 * service reads it through the runner (`git.defaultBranch`), in process and
 * through the runner child alike.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Runner } from "@dispatch/runner-protocol/contract";
import {
  agentComparisonBase,
  type ComparisonBaseAgent,
  type ComparisonUse,
} from "../src/agents/effective-base.js";

let root: string;
let child: TestLocalRunner;
const runners = { child: () => child.session };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" })
    .toString()
    .trim();

async function repo(name: string, branch: string) {
  const dir = join(root, name);
  await mkdir(dir);
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  await writeFile(join(dir, "a.txt"), "a");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

const fixtures: Record<string, string> = {};

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "comparison-base-")));
  // A clone that recorded origin/HEAD (develop), with a Dispatch worktree.
  const upstream = await repo("upstream", "develop");
  const clone = join(root, "clone");
  execFileSync("git", ["clone", "-q", upstream, clone]);
  git(clone, "worktree", "add", "-q", "-b", "agt/topic", join(root, "wt"));
  fixtures.worktree = join(root, "wt");
  // No remote; main exists locally.
  fixtures.localMain = await repo("local-main", "main");
  // No remote and no main/master: the current branch.
  fixtures.trunk = await repo("trunk", "trunk");
  // No remote, no main/master, detached: "main".
  fixtures.detached = await repo("detached", "trunk");
  git(fixtures.detached, "checkout", "-q", "--detach");
  // Outside Git, and a folder that is gone.
  fixtures.plain = join(root, "plain");
  await mkdir(fixtures.plain);
  fixtures.gone = join(root, "gone");
  child = startTestLocalRunner(join(root, "state"));
  await child.ready();
  await child.session.call(
    "runner.describe",
    {},
    { wait: true, signal: AbortSignal.timeout(5000) }
  );
}, 60_000);

afterAll(async () => {
  await child.stop();
  await rm(root, { recursive: true, force: true });
});

const worktreeAgent = (path: string): ComparisonBaseAgent => ({
  cwd: path,
  worktreePath: path,
  worktreeBranch: "agt/topic",
  baseBranch: null,
  workspacePath: null,
  workspaceBaseBranch: null,
});

const USES: ComparisonUse[] = ["changes", "review"];

describe("a local agent's comparison base", () => {
  it.each([
    ["worktree in a clone with origin/HEAD", "worktree", "develop"],
    ["no remote, main exists", "localMain", "main"],
    ["no remote default branch: the current branch", "trunk", "trunk"],
    ["detached head, no default branch", "detached", null],
    ["outside Git", "plain", null],
    ["a folder that is gone", "gone", null],
  ])("%s", async (_name, key, changes) => {
    const agent = worktreeAgent(fixtures[key]!);
    expect(await agentComparisonBase(agent, "review", undefined, runners)).toBe(
      changes
    );
    expect(
      await agentComparisonBase(agent, "changes", undefined, runners)
    ).toBe(changes);
  });

  it("without a worktree compares against nothing unless one is recorded", async () => {
    const plainCheckout: ComparisonBaseAgent = {
      ...worktreeAgent(fixtures.trunk!),
      worktreePath: null,
      worktreeBranch: null,
    };
    for (const use of USES) {
      expect(
        await agentComparisonBase(plainCheckout, use, undefined, runners)
      ).toBeNull();
    }
    const probed = {
      ...plainCheckout,
      gitContext: { worktreePath: fixtures.worktree!, isWorktree: true },
    };
    expect(
      await agentComparisonBase(probed, "changes", undefined, runners)
    ).toBe("develop");
  });

  it("for a runner agent is left to its runner", async () => {
    const runnerAgent: ComparisonBaseAgent = {
      ...worktreeAgent(fixtures.worktree!),
      cwd: "/runner/worktree",
      placement: placementForRunner("runner-a"),
      worktreePath: null,
    };
    for (const use of USES)
      expect(await agentComparisonBase(runnerAgent, use)).toBeNull();
  });

  it("is read through the runner child when it answers, else in process", async () => {
    const agent = worktreeAgent(fixtures.trunk!);

    const call = vi.fn(async () => ({
      branch: null,
      currentBranch: "from-child",
    }));
    const child = { call } as unknown as Runner;
    expect(
      await agentComparisonBase(agent, "changes", undefined, {
        child: () => child,
      })
    ).toBe("from-child");
    expect(call).toHaveBeenCalledWith(
      "git.defaultBranch",
      { target: { path: fixtures.trunk } },
      expect.anything()
    );

    expect(
      await agentComparisonBase(agent, "changes", undefined, {})
    ).toBeNull();
  });
});
