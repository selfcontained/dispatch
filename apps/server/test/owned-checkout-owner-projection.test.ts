import "./setup-runner-identity.js";
import { expect, it } from "vitest";
import { parseCodeowners } from "../src/personas/codeowners.js";
import { buildMergeRiskEvidence } from "../src/agents/merge-risk/evidence.js";

// Filesystem selection/transport lives in runner-conformance. The app owns this projection.
it.each([
  "worktree-owner",
  "main-owner",
  "moved-owner",
  "folder-owner",
  "trimmed-owner",
  null,
])("projects an owned-checkout response into evidence: %s", (persona) => {
  const data =
    persona === null
      ? null
      : JSON.stringify({
          version: 1,
          rules: [{ paths: ["src/**"], personas: [persona] }],
        });
  const evidence = buildMergeRiskEvidence({
    pullRequest: {
      number: 1,
      title: "Fixture",
      body: "",
      baseRef: "main",
      headRef: "topic",
      additions: 1,
      deletions: 0,
    },
    files: [{ path: "src/service.ts", additions: 1, deletions: 0 }],
    owners: data === null ? null : parseCodeowners(data),
    reviews: [],
    briefing: "",
    ci: { status: "unknown" },
  } as never);
  expect(evidence.change_summary.subsystems).toEqual(
    persona === null ? {} : { [persona]: 1 }
  );
});
