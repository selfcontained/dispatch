import { expect, it, vi } from "vitest";
import { pathFromWire } from "@dispatch/runner-protocol/contract";
import { withPathContext } from "../src/core/path-context.js";
import { workspaceWorkload } from "../src/workload/agents/checkout-worker.js";

it("resolves raw project input in the startup context and keeps native error spelling", async () => {
  const resolvePath = vi.fn(async (raw: string) => ({
    resolvedPath: pathFromWire(raw),
    canonicalPath: null,
    exists: false,
    isDirectory: false,
    isGitRepo: false,
    privacyRestricted: false,
    projectRoot: null,
    git: null,
    projectRootError: `ENOENT: no such file or directory, realpath '${raw}'`,
  }));
  const workspace = withPathContext(
    { ...workspaceWorkload, resolvePath },
    "/composition-base"
  );
  const result = await workspace.resolvePath!("relative/../missing", {
    projectRoot: true,
  });
  expect(resolvePath).toHaveBeenCalledWith(
    "/composition-base/relative/../missing",
    { projectRoot: true }
  );
  expect(result.projectRootError).toBe(
    "ENOENT: no such file or directory, realpath 'relative/../missing'"
  );
});
it("leaves runners without an embedding base on their own context", () => {
  expect(withPathContext(workspaceWorkload, undefined)).toBe(workspaceWorkload);
});
