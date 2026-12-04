/** Recorded fake-gh input/output pins, independent of app grading and projection. */
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { localPullRequestEvidence } from "../src/workload/agents/remote/github-runner-executor.js";
import { fixtureGh, BASE, HEAD } from "./fixtures/merge-risk-cli.js";
const commands = {
  prView: {
    args: [
      "pr",
      "view",
      "9",
      "--repo",
      "acme/widgets",
      "--json",
      "number,title,body,state,isDraft,mergedAt,additions,deletions,baseRefName,headRefName,headRefOid,files,statusCheckRollup",
    ],
    options: { timeoutMs: 30000, allowedExitCodes: [0, 1] },
  },
  pullBase: {
    args: ["api", "repos/acme/widgets/pulls/9", "--jq", ".base.sha"],
    options: { timeoutMs: 15000, allowedExitCodes: [0, 1] },
  },
  compare: {
    args: [
      "api",
      `repos/acme/widgets/compare/${BASE}...${HEAD}`,
      "--jq",
      "[.files[] | {path: .filename, additions, deletions, patch}]",
    ],
    options: { timeoutMs: 20000, allowedExitCodes: [0, 1] },
  },
};
const sha = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
it("preserves the recorded details, compare payload and exact CLI requests", async () => {
  const fixture = fixtureGh(),
    evidence = localPullRequestEvidence(fixture.run),
    target = { owner: "acme", repo: "widgets", number: 9 };
  expect(sha(await evidence.details(target))).toBe(
    "a9ed0bab089e600b6c148c869226c86ba1599a822b3e40527a6403b9ad1458dc"
  );
  expect(fixture.calls).toEqual([commands.prView]);
  fixture.calls.length = 0;
  expect(sha(await evidence.diff({ ...target, head: HEAD }))).toBe(
    "1f9a6a0276bfc52c93ed00d0ec710c8c3e6116e1a4d0d3e5119a192cc9bb572a"
  );
  expect(fixture.calls).toEqual([commands.pullBase, commands.compare]);
});
