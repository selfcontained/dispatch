import { expect, it } from "vitest";
import { projectKey } from "../src/runners/repository-identity.js";
it("project keys follow D8's order", () => {
  expect(projectKey(null)).toBeNull();
  expect(projectKey({ repoRoot: null, repository: null })).toBeNull();
  expect(projectKey({ repoRoot: "/a", repository: "https://x/y" })).toBe("/a");
});
