import { expect, it, vi } from "vitest";
import { resolveWorktreeRoot } from "../src/workload/shared/git/git-context.js";
it("keeps the checkout root when common-directory probing is rejected", async () => {
  const command = vi.fn(async (_bin: string, args: string[]) => {
    if (args.includes("--git-common-dir"))
      throw new Error("common directory rejected");
    if (args.includes("--show-toplevel"))
      return { stdout: "/fixture/repo", stderr: "", exitCode: 0 };
    if (args.includes("--is-inside-work-tree"))
      return { stdout: "true", stderr: "", exitCode: 0 };
    return { stdout: "", stderr: "", exitCode: 0 };
  });
  expect(
    await resolveWorktreeRoot("/fixture/repo/sub", { commandRunner: command })
  ).toBe("/fixture/repo");
  expect(
    command.mock.calls.some(([, args]) => args.includes("--show-toplevel"))
  ).toBe(true);
});
