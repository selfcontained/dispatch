import { expect, it, vi } from "vitest";
import { createRunnerDirectory } from "@dispatch/runner-host";
import {
  applied,
  RunnerCallError,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { sessionFilesWorkload } from "../../runner/src/workload/agents/checkout-worker.js";
it("never executes the controller workload after losing a files.put reply", async () => {
  const { runnerDirectory, defaultRunnerPlacement, withSessionFileBlob } =
    createRunnerDirectory({ privateState: {} as never, engines: {} as never });
  const put = vi.spyOn(sessionFilesWorkload, "put");
  const child = {
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    sendBlob: async () => {},
    call: async () => {
      throw new RunnerCallError({
        code: "unknown_outcome",
        message: "Lost reply",
      });
    },
  };
  const unread = async (): Promise<never> => {
    throw new Error("Fixture must never read upload bytes");
  };
  try {
    await expect(
      withSessionFileBlob(
        {
          path: "/fixture/upload.txt",
          purpose: "prompt",
          digest: unread,
          source: unread,
        },
        async (blob) =>
          applied(
            await runnerDirectory(
              { child: () => child as never },
              {
                id: "agent",
                cwd: "/fixture",
                worktreePath: null,
                workspacePath: null,
                placement: defaultRunnerPlacement(),
              }
            )
              .for(defaultRunnerPlacement())
              .call("files.put", {
                session: sessionFromWire("agent"),
                name: "upload.txt",
                size: 0,
                digest: "",
                blob,
              })
          )
      )
    ).rejects.toMatchObject({ code: "unknown_outcome" });
    expect(put).not.toHaveBeenCalled();
  } finally {
    put.mockRestore();
  }
});
