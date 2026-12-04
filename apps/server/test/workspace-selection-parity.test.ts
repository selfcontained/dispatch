import { testCheckoutRunners } from "./helpers/checkout-runner.js";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  pathFromWire,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { runnerDirectory } from "../../../packages/runner-host/src/runners/directory.js";
import type { RemoteRunnerService } from "../../../packages/runner-host/src/runners/enrolled/service.js";
import {
  placementForRunner,
  controllerPlacement,
} from "../../../packages/runner-host/src/runners/placement.js";
import * as gitContext from "../../../packages/runner/src/workload/shared/git/git-context.js";
import { inferRepositoryUrl } from "../../../packages/runner/src/workload/agents/checkout-worker.js";

it("selects a workspace through the runner with main's directory, Git, and error semantics", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "workspace-select-"))
  );
  const home = join(root, "home");
  const repo = join(root, "repo");
  const sub = join(repo, "sub");
  const file = join(root, "file");
  const missing = join(root, "missing");
  const id = "agt_selection";
  const runner = runnerDirectory(testCheckoutRunners({ id, cwd: home }), {
    id,
    cwd: home,
    workspacePath: null,
    worktreePath: null,
    placement: controllerPlacement(),
  }).for(controllerPlacement());
  const select = (path: string) =>
    runner.call("workspace.select", {
      session: sessionFromWire(id),
      path: pathFromWire(path),
    });
  const facts = (
    path: string,
    moved: boolean,
    repositoryRoot: string | null
  ) => ({
    path,
    moved,
    origin: null,
    repositoryRoot,
    checkoutRoot: home,
    branch: repositoryRoot ? "main" : null,
    git: repositoryRoot
      ? expect.objectContaining({
          repoRoot: repositoryRoot,
          worktreePath: path,
        })
      : null,
  });
  try {
    await mkdir(home);
    await mkdir(sub, { recursive: true });
    execFileSync("git", ["-C", repo, "init", "-qb", "main"]);
    await writeFile(file, "");
    await expect(inferRepositoryUrl(repo)).rejects.toThrow();
    expect(await select(sub)).toEqual(facts(repo, true, repo));
    expect(await select(home)).toEqual(facts(home, false, null));
    expect(await select(root)).toEqual(facts(root, true, null));
    await expect(select(missing)).rejects.toMatchObject({
      message: missing + " does not exist.",
      details: { status: 400 },
    });
    await expect(select(file)).rejects.toMatchObject({
      message: file + " is not a directory.",
      details: { status: 400 },
    });
    if (process.platform !== "win32") {
      const unusual = repo + "\\";
      await mkdir(unusual);
      expect(await select(unusual)).toEqual(facts(repo, true, repo));
    }
    vi.spyOn(gitContext, "probeGitContext").mockResolvedValueOnce({
      status: "error",
    });
    await expect(select(repo)).rejects.toMatchObject({
      message: "Could not read git state in " + repo + ".",
      details: { status: 400 },
    });
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});

it("describes the bound enrolled checkout before a launch borrows it", async () => {
  const placement = placementForRunner("fixture");
  const agent = {
    id: "agt_owner",
    placement,
    cwd: "/work/checkout",
    worktreePath: null,
    workspacePath: null,
  };
  const binding = {
    path: "/work/current",
    moved: true,
    origin: "https://github.com/example/repo",
  };
  const call = vi.fn().mockResolvedValue(binding);
  const runner = runnerDirectory(
    { remote: { call } as unknown as RemoteRunnerService },
    agent
  ).for(placement);
  await expect(
    runner.call("workspace.describe", { session: sessionFromWire(agent.id) })
  ).resolves.toEqual(binding);
  expect(call).toHaveBeenCalledTimes(1);
  await expect(
    runner.call("workspace.describe", { session: sessionFromWire("agt_other") })
  ).rejects.toMatchObject({ code: "invalid" });
  expect(call).toHaveBeenCalledTimes(1);
});
