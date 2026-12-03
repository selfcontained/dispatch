import {
  recoveryRepository,
  recoveryChild,
  readyRecoveryChild,
  blockingGit,
  killRecoveryProcess,
  stopBlockedGit,
} from "./helpers/child-recovery.js";

import { readFile, rm } from "node:fs/promises";

import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runnerDirectory } from "../../../packages/runner-host/src/runners/directory.js";
import { controllerPlacement } from "../../../packages/runner-host/src/runners/placement.js";

import { startTestLocalRunner } from "./helpers/local-runner-child.js";

it("path.resolve reads identically when a real child dies during its Git command", async () => {
  const op = "path.resolve" as const;
  const { root, repo } = await recoveryRepository();
  const request = { path: repo, git: false, projectRoot: true } as const;
  const healthy = await recoveryChild(root, "healthy");
  let interrupted: ReturnType<typeof startTestLocalRunner> | undefined;
  const marker = join(root, "git-pid");
  const kill = killRecoveryProcess;
  try {
    await readyRecoveryChild(healthy);
    const expected = await runnerDirectory({ child: () => healthy.session })
      .for(controllerPlacement())
      .call(op, request);
    interrupted = await recoveryChild(
      root,
      "interrupted",
      await blockingGit(root, marker)
    );
    await readyRecoveryChild(interrupted);
    const childPid = interrupted.current()!.pid;
    const child = interrupted;
    const pending = runnerDirectory({ child: () => child.session })
      .for(controllerPlacement())
      .call(op, request, { signal: AbortSignal.timeout(5_000) });
    await vi.waitFor(
      async () => expect(await readFile(marker, "utf8")).toMatch(/^\d+$/),
      { timeout: 5_000 }
    );
    kill(childPid);
    await expect(pending).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      runnerDirectory({ child: () => child.session })
        .for(controllerPlacement())
        .call(op, request as never)
    ).rejects.toMatchObject({ code: "unavailable" });
    await interrupted.stop();
    interrupted = startTestLocalRunner(join(root, "interrupted"));
    await interrupted.ready();
    await interrupted.session.call(
      "runner.describe",
      {},
      { wait: true, signal: AbortSignal.timeout(5000) }
    );
    expect(
      await runnerDirectory({ child: () => interrupted!.session })
        .for(controllerPlacement())
        .call(op, request as never)
    ).toEqual(expected);
  } finally {
    await stopBlockedGit(marker);
    await interrupted?.stop();
    await healthy.stop();
    await rm(root, { recursive: true, force: true });
  }
});
