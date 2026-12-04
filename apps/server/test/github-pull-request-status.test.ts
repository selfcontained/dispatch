/*
 * `github.pr.status`: one executor for every placement. Main's local read
 * (credential-scoped first, else the plain query shared for a minute) is
 * pinned here with fixture commands only; nothing reaches GitHub.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PULL_REQUEST_ACTIVE_REFRESH_MS,
  type GitHubPullRequestObservation,
} from "@dispatch/runner-protocol";
import {
  RunnerCallError,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import type { Pool } from "pg";

import {
  createRunnerPullRequestReader,
  pullRequestQueryArgs,
} from "../src/agents/pull-request-reader.js";
import { PullRequestRefresher } from "../src/agents/pull-request-refresher.js";
import type { CommandRunner } from "../src/shared/lib/run-command.js";

const target = { owner: "a", repo: "b", number: 1 };
const scoped = {
  state: "OPEN",
  draft: false,
  title: "Scoped",
  head: "sha",
  rollup: [],
  credentialContext: "c".repeat(64),
} satisfies GitHubPullRequestObservation;
afterEach(() => vi.useRealTimers());
describe("PR reads through the agent's runner", () => {
  it("projects the runner's answer exactly as main's local read did", async () => {
    const runner = {
      call: ((_op: string, input: typeof target) =>
        Promise.resolve(scoped)) as Runner["call"],
    };
    const read = createRunnerPullRequestReader(() => runner);
    expect(
      await read("https://github.com/A/B/pull/01#discussion", "Old", null)
    ).toEqual({
      url: "https://github.com/a/b/pull/1",
      title: "Scoped",
      status: "Open",
      ci: expect.objectContaining({
        headSha: "sha",
        availability: "available",
        summary: expect.objectContaining({ status: "none", total: 0 }),
      }),
    });
    expect(
      await read("https://example.com/a/b/pull/1", "Other", "beta")
    ).toEqual({
      url: "https://example.com/a/b/pull/1",
      title: "Other",
      status: "Unavailable",
    });
  });

  it("keeps unavailable PR rows and backoff after a lost runner reply", async () => {
    vi.useFakeTimers();
    const childCall = vi.fn(async (): Promise<GitHubPullRequestObservation> => {
      throw new RunnerCallError({
        code: "unknown_outcome",
        message: "The github.pr.status reply did not arrive",
      });
    });
    const child = {
      connection: { state: "ready", epoch: 1, onChange: () => () => {} },
      call: childCall,
    } as unknown as Runner;
    const url = "https://github.com/a/b/pull/1";
    const query = vi.fn(async (sql: string) => ({
      rows: sql.includes("FROM blocks")
        ? [
            {
              id: "post",
              author_agent_id: "a",
              attachments: [{ type: "pr", url, title: "PR" }],
            },
          ]
        : [],
    }));
    const service = new PullRequestRefresher({
      pool: { query } as unknown as Pool,
      listAgents: async () => [{ id: "a", runnerId: null }],
      publish: vi.fn(),
      read: createRunnerPullRequestReader(() => child),
      warn: vi.fn(),
    });
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(200);
      expect(childCall).toHaveBeenCalledTimes(1);
      expect(service.get("a")[0]).toMatchObject({
        status: "Unavailable",
      });
      // A failed runner read uses the same failure backoff as enrolled reads.
      await vi.advanceTimersByTimeAsync(PULL_REQUEST_ACTIVE_REFRESH_MS + 1_000);
      expect(childCall).toHaveBeenCalledTimes(1);

      childCall.mockRejectedValueOnce(
        new RunnerCallError({ code: "failed", message: "gh failed" })
      );
      await expect(service.refreshOne("a", url)).rejects.toThrow(
        "Could not refresh PR. Check GitHub authentication and try again."
      );
    } finally {
      await service.stop();
    }
  });
});
