import { pullRequestQueryArgs } from "@dispatch/runner-protocol/github-pr-observation";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitHubPullRequestObservation } from "@dispatch/runner-protocol";
import type { CommandRunner } from "@dispatch/runner-utils/shared/lib/run-command";
import {
  GitHubPullRequestStatus,
  localPullRequestStatus,
} from "../src/workload/agents/remote/github-runner-executor.js";
const target = { owner: "a", repo: "b", number: 1 };
const scoped = {
  state: "OPEN",
  draft: false,
  title: "Scoped",
  head: "sha",
  rollup: [],
  credentialContext: "c".repeat(64),
} satisfies GitHubPullRequestObservation;
const plainStdout = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        state: "MERGED",
        isDraft: false,
        title: "Plain",
        headRefOid: "sha",
        commits: {
          nodes: [{ commit: { oid: "sha", statusCheckRollup: null } }],
        },
      },
    },
  },
});

function commands(stdout = plainStdout) {
  return vi.fn<CommandRunner>(async () => ({
    exitCode: 0,
    stdout,
    stderr: "",
  }));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the pull request status executor", () => {
  it("reads with the credential scope first and does not cache it", async () => {
    const run = commands();
    const status = vi.fn(async () => scoped);
    const executor = localPullRequestStatus(run, { status });
    expect(await executor.read(target)).toEqual(scoped);
    expect(await executor.read(target)).toEqual(scoped);
    expect(status).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
  });

  it("falls back to main's plain query and shares its answer for a minute", async () => {
    vi.useFakeTimers();
    const run = commands();
    const status = vi.fn(async () => {
      throw new Error("no token");
    });
    const executor = localPullRequestStatus(run, { status });
    const [first, second] = await Promise.all([
      executor.read(target),
      executor.read({ owner: "A", repo: "B", number: 1 }),
    ]);
    expect(first).toEqual({
      state: "MERGED",
      draft: false,
      title: "Plain",
      head: "sha",
      rollup: [],
    });
    expect(second).toBe(first);
    expect(run).toHaveBeenCalledExactlyOnceWith(
      "gh",
      pullRequestQueryArgs("a", "b", "1"),
      { timeoutMs: 10_000, allowedExitCodes: [0, 1] }
    );
    vi.advanceTimersByTime(59_000);
    await executor.read(target);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    await executor.read(target);
    expect(run).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenCalledTimes(4);
  });

  it("shares a failed plain read for a minute too, and forgets it on reset", async () => {
    const run = vi.fn<CommandRunner>(async () => {
      throw new Error("offline");
    });
    const executor = localPullRequestStatus(run, null);
    await expect(executor.read(target)).rejects.toThrow("offline");
    await expect(executor.read(target)).rejects.toThrow("offline");
    expect(run).toHaveBeenCalledTimes(1);
    executor.reset();
    await expect(executor.read(target)).rejects.toThrow("offline");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("skips the credential scope when an older app does not ask for it", async () => {
    const plain = vi.fn(async () => plainStdout);
    const status = vi.fn(async () => scoped);
    const executor = new GitHubPullRequestStatus({ status }, plain);
    expect((await executor.read(target, undefined, false)).title).toBe("Plain");
    expect(status).not.toHaveBeenCalled();
  });
});
