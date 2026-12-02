// Register the workload mock before imports that construct the local runner.
import { fallback } from "./helpers/recovery-workload-mock.js";
import {
  recoveryRepository,
  recoveryChild,
  readyRecoveryChild,
  blockingGit,
  killRecoveryProcess,
  stopBlockedGit,
} from "./helpers/child-recovery.js";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runnerDirectory } from "../src/runners/directory.js";
import { controllerPlacement } from "../src/runners/placement.js";
import { startTestLocalRunner } from "./helpers/local-runner-child.js";

it("git.origin reads identically when a real child dies during its Git command", async () => {
  const op = "git.origin" as const;
  const { root, repo } = await recoveryRepository();
  const request = { path: repo };
  const native = vi.spyOn(fallback.workload!, "run");
  const healthy = await recoveryChild(root, "healthy");
  let interrupted: ReturnType<typeof startTestLocalRunner> | undefined;
  const marker = join(root, "git-pid");
  const kill = killRecoveryProcess;
  try {
    await readyRecoveryChild(healthy);
    const expected = await runnerDirectory({ child: () => healthy.session })
      .for(controllerPlacement)
      .call(op, request);
    expect(native).not.toHaveBeenCalled();
    interrupted = await recoveryChild(
      root,
      "interrupted",
      await blockingGit(root, marker)
    );
    await readyRecoveryChild(interrupted);
    const childPid = interrupted.current()!.pid;
    const child = interrupted;
    const pending = runnerDirectory({ child: () => child.session })
      .for(controllerPlacement)
      .call(op, request, { signal: AbortSignal.timeout(5_000) });
    await vi.waitFor(
      async () => expect(await readFile(marker, "utf8")).toMatch(/^\d+$/),
      { timeout: 5_000 }
    );
    kill(childPid);
    expect(await pending).toEqual(expected);
    expect(native).toHaveBeenCalledTimes(1);
    expect(native.mock.calls[0][0]).toBe(op);
  } finally {
    await stopBlockedGit(marker);
    await interrupted?.stop();
    await healthy.stop();
    native.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
