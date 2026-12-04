import {
  applied,
  sessionFromWire,
  pathFromWire,
} from "@dispatch/runner-protocol/contract";
import {
  recoveryRepository,
  recoveryChild,
  readyRecoveryChild,
  blockingGit,
  killRecoveryProcess,
  stopBlockedGit,
} from "./helpers/child-recovery-slice-g.js";
import { runnerDirectory } from "./helpers/operation-directory-slice-g.js";

import { readFile, rm, writeFile } from "node:fs/promises";

import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { controllerPlacement } from "./helpers/operation-directory-slice-g.js";
import { startTestLocalRunner } from "./helpers/local-runner-child.js";

it("bound roots read identically when a bound child dies during its Git command", async () => {
  const op = "git.roots" as const;
  const { root, repo } = await recoveryRepository();
  const agent = {
    id: "root-recovery",
    cwd: repo,
    placement: controllerPlacement(),
    workspacePath: null,
    worktreePath: null,
  };
  const bind = (child: ReturnType<typeof startTestLocalRunner>) =>
    child.session
      .call("workspace.prepare", {
        session: sessionFromWire(agent.id),
        source: { directory: pathFromWire(repo) },
        copyIgnored: [],
        installDependencies: false,
      })
      .then(applied);
  const read = (child: ReturnType<typeof startTestLocalRunner>) =>
    runnerDirectory({ child: () => child.session }, agent)
      .for(controllerPlacement())
      .call("git.roots", {
        target: { session: sessionFromWire(agent.id), checkout: "current" },
      });
  const healthy = await recoveryChild(root, "healthy");
  let interrupted: ReturnType<typeof startTestLocalRunner> | undefined;
  const marker = join(root, "git-pid");
  const kill = killRecoveryProcess;
  try {
    await readyRecoveryChild(healthy);
    await bind(healthy);
    const expected = await read(healthy);
    expect(JSON.stringify(expected)).toBe(
      JSON.stringify({
        checkoutRoot: repo,
        repositoryRoot: repo,
      })
    );
    const enable = join(root, "block-git");
    interrupted = await recoveryChild(
      root,
      "interrupted",
      await blockingGit(root, marker, enable)
    );
    await readyRecoveryChild(interrupted);
    await bind(interrupted);
    await writeFile(enable, "block");
    const childPid = interrupted.current()!.pid;
    const pending = read(interrupted);
    await vi.waitFor(
      async () => expect(await readFile(marker, "utf8")).toMatch(/^\d+$/),
      { timeout: 5_000 }
    );
    kill(childPid);
    await expect(pending).rejects.toMatchObject({ code: "unavailable" });
    await expect(read(interrupted)).rejects.toMatchObject({
      code: "unavailable",
    });
    await interrupted.stop();
    interrupted = startTestLocalRunner(join(root, "interrupted"));
    await interrupted.ready();
    await interrupted.session.call(
      "runner.describe",
      {},
      { wait: true, signal: AbortSignal.timeout(5000) }
    );
    expect(await read(interrupted)).toEqual(expected);
  } finally {
    await stopBlockedGit(marker);
    await interrupted?.stop();
    await healthy.stop();
    await rm(root, { recursive: true, force: true });
  }
});
