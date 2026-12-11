import { expect, it, vi } from "vitest";
import { createRunnerDirectory } from "@dispatch/runner-host";
import {
  applied,
  RunnerCallError,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { workspaceWorkload } from "../../runner/src/workload/agents/checkout-worker.js";
it.each(["unavailable", "unknown_outcome"] as const)(
  "never runs a local release after a carrier reports %s",
  async (code) => {
    const host = createRunnerDirectory({
      privateState: {} as never,
      engines: {} as never,
    });
    const release = vi.spyOn(workspaceWorkload, "release");
    const child = {
      connection: { state: "ready", epoch: 1, onChange: () => () => {} },
      call: async () => {
        throw new RunnerCallError({ code, message: "fixture loss" });
      },
    };
    const placement = host.defaultRunnerPlacement();
    const runner = host
      .runnerDirectory(
        { child: () => child as never },
        {
          id: "archive",
          cwd: "/fixture",
          worktreePath: "/fixture",
          workspacePath: null,
          placement,
        }
      )
      .for(placement);
    try {
      await expect(
        runner.call("workspace.release", {
          session: sessionFromWire("archive"),
          deleteBranch: true,
          originalBranch: "feature",
        })
      ).rejects.toMatchObject({ code });
      expect(release).not.toHaveBeenCalled();
    } finally {
      release.mockRestore();
    }
  }
);
