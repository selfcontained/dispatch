import { expect, it, vi } from "vitest";
import { localPullRequestStatus } from "../src/workload/agents/remote/github-runner-executor.js";
it.each([
  ["OPEN", false],
  ["OPEN", true],
  ["MERGED", true],
  ["CLOSED", false],
] as const)("coalesces %s (draft %s) reads", async (state, isDraft) => {
  const run = vi
    .fn()
    .mockResolvedValue({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              state,
              isDraft,
              title: "Fix",
              headRefOid: "abc",
              commits: {
                nodes: [{ commit: { oid: "abc", statusCheckRollup: null } }],
              },
            },
          },
        },
      }),
    });
  const status = localPullRequestStatus(run, null);
  const target = { owner: "a", repo: "b", number: 1 };
  const results = await Promise.all([status.read(target), status.read(target)]);
  expect(results[0]).toMatchObject({
    state,
    draft: isDraft,
    title: "Fix",
    head: "abc",
    rollup: [],
  });
  expect(results[1]).toEqual(results[0]);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]![1]).toContain("graphql");
  expect(run.mock.calls[0]![1]).toEqual(
    expect.arrayContaining(["--hostname", "github.com"])
  );
});
