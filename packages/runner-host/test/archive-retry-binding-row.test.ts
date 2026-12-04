import { expect, it } from "vitest";
import { bindingFromRow } from "../src/runners/local-bindings.js";
it("projects the retained error-row worktree for archive retry import", () => {
  const binding = bindingFromRow({
    id: "agt_archive",
    cwd: "/fixture/checkout",
    worktreePath: "/fixture/checkout",
    worktreeBranch: "archive",
    baseBranch: "main",
    workspacePath: null,
  });
  expect(binding).not.toBeNull();
  expect(binding).toEqual({
    session: "agt_archive",
    path: "/fixture/checkout",
    iconRoot: "/fixture/checkout",
    currentPath: null,
    worktree: { path: "/fixture/checkout", branch: "archive", base: "main" },
  });
});
