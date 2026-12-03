import {
  recoveryRepository,
  recoveryChild,
  readyRecoveryChild,
  blockingGit,
  killRecoveryProcess,
  stopBlockedGit,
} from "./helpers/child-recovery.js";
import { pathFromWire } from "@dispatch/runner-protocol/contract";

import { readFile, rm } from "node:fs/promises";

import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runnerDirectory } from "../src/runners/directory.js";
import { controllerPlacement } from "../src/runners/placement.js";
import { startTestLocalRunner } from "./helpers/local-runner-child.js";

it.each([false, true])(
  "git.roots checkoutOnly=%s reads identically when a real child dies during its Git command",
  async (checkoutOnly) => {
    const op = "git.roots" as const;
    const { root, repo } = await recoveryRepository();
    const request = {
      target: { path: pathFromWire(repo) },
      ...(checkoutOnly && { checkoutOnly: true as const }),
    };
    const healthy = await recoveryChild(root, "healthy");
    let interrupted: ReturnType<typeof startTestLocalRunner> | undefined;
    const marker = join(root, "git-pid");
    const kill = killRecoveryProcess;
    try {
      await readyRecoveryChild(healthy);
      const expected = await runnerDirectory({ child: () => healthy.session })
        .for(controllerPlacement())
        .call(op, request);
      expect(expected).toEqual({
        repositoryRoot: checkoutOnly ? null : repo,
        checkoutRoot: repo,
      });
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
      await expect(pending).rejects.toMatchObject({ code: "unknown_outcome" });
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
  }
);
