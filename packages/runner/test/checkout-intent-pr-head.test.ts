import { it, expect, vi } from "vitest";
import { getPullRequestHead } from "../src/workload/shared/github/pr.js";
it("preserves the PR head lookup's command and response failures", async () => {
  const target = { owner: "owner", repo: "repo", number: 12, cwd: "/repo" };
  const failure = new Error("gh: fixture failure");
  await expect(
    getPullRequestHead(target, async () => {
      throw failure;
    })
  ).rejects.toBe(failure);
  for (const stdout of [
    "{}",
    '{"url":"https://github.com/o/r.git","branch":""}',
  ]) {
    await expect(
      getPullRequestHead(target, async () => ({
        stdout,
        stderr: "",
        exitCode: 0,
      }))
    ).rejects.toThrow("GitHub pull request source branch is unavailable.");
  }
  let parseFailure: unknown;
  try {
    JSON.parse("!");
  } catch (error) {
    parseFailure = error;
  }
  await expect(
    getPullRequestHead(target, async () => ({
      stdout: "!",
      stderr: "",
      exitCode: 0,
    }))
  ).rejects.toEqual(parseFailure);
});

it("uses the runner GitHub query for a same-repository head", async () => {
  const target = { owner: "owner", repo: "repo", number: 12, cwd: "/repo" };
  const head = { url: "https://github.com/owner/repo.git", branch: "topic" };
  const run = vi.fn(async () => ({
    stdout: JSON.stringify(head),
    stderr: "",
    exitCode: 0,
  }));
  expect(await getPullRequestHead(target, run)).toEqual(head);
  expect(run).toHaveBeenCalledWith(
    "gh",
    [
      "api",
      "repos/owner/repo/pulls/12",
      "--jq",
      "{url:.head.repo.clone_url,branch:.head.ref}",
    ],
    { cwd: "/repo", timeoutMs: 15000 }
  );
});
