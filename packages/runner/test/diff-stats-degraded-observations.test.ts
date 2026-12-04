import { expect, it, vi } from "vitest";
import { getDiffStatsComputation } from "../src/workload/shared/git/diff-stats.js";
import type { RunCommandResult } from "../src/workload/shared/lib/run-command.js";
const gitResult = (
  exitCode: number,
  stdout = "",
  stderr = ""
): RunCommandResult => ({ exitCode, stdout, stderr });
it("marks merge-base exit 128 as a default-adapter failure", async () => {
  const runGitCommand = vi.fn(
    async (_command: string, args: string[]): Promise<RunCommandResult> => {
      const key = args.join(" ");
      if (key === "-C /tmp/wt rev-parse --verify --quiet origin/main") {
        return gitResult(0, "origin/main\n");
      }
      if (key === "-C /tmp/wt merge-base HEAD origin/main") {
        return gitResult(128, "", "fatal: bad revision");
      }
      throw new Error(`Unexpected command: ${key}`);
    }
  );
  const result = await getDiffStatsComputation("/tmp/wt", "main", {
    runCommand: runGitCommand,
  });
  expect(result).toMatchObject({ kind: "failure", stats: null });
  expect(result.kind === "failure" && result.error).toBeInstanceOf(Error);
});
it("publishes usable default-adapter stats after check-ignore fails", async () => {
  const runGitCommand = vi.fn(
    async (_command: string, args: string[]): Promise<RunCommandResult> => {
      const key = args.join(" ");
      if (key === "-C /tmp/wt rev-parse --verify --quiet origin/main") {
        return gitResult(0, "origin/main\n");
      }
      if (key === "-C /tmp/wt merge-base HEAD origin/main") {
        return gitResult(0, "abcd1234\n");
      }
      if (key === "-C /tmp/wt diff abcd1234 --numstat") {
        return gitResult(0, "3\t1\tsrc/foo.ts\n");
      }
      if (key === "-C /tmp/wt ls-files --others --exclude-standard") {
        return gitResult(0);
      }
      if (args.includes("check-ignore")) {
        throw new Error("check-ignore unavailable");
      }
      throw new Error(`Unexpected command: ${key}`);
    }
  );
  const result = await getDiffStatsComputation("/tmp/wt", "main", {
    runCommand: runGitCommand,
  });
  expect(result).toMatchObject({
    kind: "partial",
    stats: { added: 3, deleted: 1, files: 1 },
  });
  expect(result.kind === "partial" && result.error).toEqual(
    new Error("check-ignore unavailable")
  );
});
