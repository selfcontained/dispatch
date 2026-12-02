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
import { AgentManager } from "../src/agents/manager.js";
import {
  sessionFromWire,
  pathFromWire,
} from "@dispatch/runner-protocol/contract";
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
import { controllerPlacement } from "../src/runners/placement.js";
import { startTestLocalRunner } from "./helpers/local-runner-child.js";

it("manager roots read identically when a bound child dies during its Git command", async () => {
  const op = "git.roots" as const;
  const { root, repo } = await recoveryRepository();
  const agent = {
    id: "root-recovery",
    cwd: repo,
    placement: controllerPlacement,
    workspacePath: null,
    worktreePath: null,
  };
  const bind = (child: ReturnType<typeof startTestLocalRunner>) =>
    child.session.call("workspace.prepare", {
      session: sessionFromWire(agent.id),
      source: { directory: pathFromWire(repo) },
      copyIgnored: [],
      installDependencies: false,
    });
  const read = (child: ReturnType<typeof startTestLocalRunner>) =>
    AgentManager.prototype.inspectCheckout.call(
      {
        checkoutReadRunners: () => ({
          local: undefined,
          child: () => child.session,
        }),
      } as never,
      agent as never,
      { kind: "roots" }
    );
  const native = vi.spyOn(fallback.workload!, "run");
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
        kind: "roots",
        checkoutRoot: repo,
        repositoryRoot: repo,
      })
    );
    expect(native).not.toHaveBeenCalled();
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
