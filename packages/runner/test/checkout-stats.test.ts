import { afterEach, expect, it, vi } from "vitest";
import { readCheckoutView } from "../src/workload/agents/checkout-view.js";
import { runCommand } from "../src/workload/shared/lib/run-command.js";
vi.mock("../src/workload/shared/lib/run-command.js");
afterEach(() => vi.restoreAllMocks());
const view = {
  kind: "stats",
  baseBranch: "main",
  includeUncommitted: true,
} as const;
const totals = { files: 1, added: 2, deleted: 0 };
const stats = { ...totals, excludingTests: totals, computedAt: 123 };
it.each(["success", "partial"] as const)(
  "produces the typed %s stats observation",
  async (kind) => {
    vi.spyOn(Date, "now").mockReturnValue(123);
    vi.mocked(runCommand).mockImplementation(async (_command, args) => {
      const command = args[2];
      if (command === "check-ignore" && kind === "partial")
        throw new Error("Best-effort Git probe failed");
      const stdout =
        command === "diff"
          ? "2\t0\tsource.ts\n"
          : command === "rev-parse" || command === "merge-base"
            ? "abcdef\n"
            : "";
      return {
        exitCode: command === "check-ignore" ? 1 : 0,
        stdout,
        stderr: "",
      };
    });
    expect(await readCheckoutView("/repo", view, true)).toEqual({
      ...stats,
      outcome: kind,
    });
  }
);
