import { expect, it, vi } from "vitest";
it("manager roots use git.roots for an enrolled session and retain reply bytes", async () => {
  const { AgentManager } = await import("./helpers/agent-manager.js");
  const { placementForRunner } =
    await import("./helpers/runner-host-public.js");
  const call = vi.fn(async () => ({
    checkoutRoot: "/runner/worktree",
    repositoryRoot: "/runner/repo",
  }));
  const result = await AgentManager.prototype.inspectCheckout.call(
    {
      checkoutReadRunners: () => ({
        local: undefined,
        remote: { call },
      }),
    } as never,
    {
      id: "roots-agent",
      cwd: "/runner/worktree",
      placement: placementForRunner("enrolled"),
      worktreePath: null,
      workspacePath: null,
    } as never,
    { kind: "roots" }
  );
  expect(JSON.stringify(result)).toBe(
    '{"kind":"roots","checkoutRoot":"/runner/worktree","repositoryRoot":"/runner/repo"}'
  );
  expect(call).toHaveBeenCalledExactlyOnceWith(
    "enrolled",
    "git.roots",
    { target: { session: "roots-agent", checkout: "current" } },
    undefined,
    undefined
  );
});
