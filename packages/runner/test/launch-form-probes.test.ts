import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import * as command from "../src/workload/shared/lib/run-command.js";
import * as privacy from "@dispatch/runner-utils/shared/mac-path-privacy";
import { resolveTilde } from "../src/workload/shared/lib/resolve-tilde.js";
import {
  inspectLocalPath,
  completeLocalPath,
  listLocalRemoteBranches,
} from "../src/workload/agents/local-workspace-probes.js";
let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "launch-probe-"));
  vi.spyOn(os, "homedir").mockReturnValue(home);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});
const info = async (raw: string) => ({
  body: JSON.stringify(
    await inspectLocalPath(
      resolveTilde(raw.trim()),
      privacy.shouldSkipAutomaticMacPathProbe
    )
  ),
});
const complete = async (raw: string) => ({
  body: JSON.stringify(
    await completeLocalPath(
      raw.trim(),
      privacy.shouldSkipAutomaticMacPathProbe,
      20
    )
  ),
});
const facts = (
  resolvedPath: string,
  exists = false,
  isDirectory = false,
  isGitRepo = false,
  privacyRestricted = false
) =>
  JSON.stringify({
    exists,
    isDirectory,
    isGitRepo,
    privacyRestricted,
    resolvedPath,
  });

it("returns main's path facts and preserves the typed path through symlinks", async () => {
  const repo = path.join(home, "repo");
  await mkdir(repo);
  execFileSync("git", ["init", "-q", repo]);
  const link = path.join(home, "link");
  await symlink(repo, link);
  await writeFile(path.join(home, "file"), "fixture");
  expect((await info(" relative ")).body).toBe(facts("relative"));
  expect((await info("~/missing")).body).toBe(
    facts(path.join(home, "missing"))
  );
  expect((await info("~/file")).body).toBe(
    facts(path.join(home, "file"), true)
  );
  expect((await info(" ~ ")).body).toBe(facts(home, true, true));
  const run = vi.spyOn(command, "runCommand");
  expect((await info(" ~/link ")).body).toBe(facts(link, true, true, true));
  expect(run).toHaveBeenCalledWith(
    "git",
    ["-C", link, "rev-parse", "--is-inside-work-tree"],
    { timeoutMs: 3000, allowedExitCodes: [0, 1, 128] }
  );
  run.mockRejectedValueOnce(new Error("git timed out"));
  expect((await info(link)).body).toBe(facts(link));
});

it("skips protected automatic probes before inspecting the directory", async () => {
  const protectedPath = path.join(home, "Documents");
  await mkdir(protectedPath);
  await mkdir(path.join(protectedPath, "visible-if-read"));
  vi.spyOn(privacy, "shouldSkipAutomaticMacPathProbe").mockImplementation(
    (candidate, root) => privacy.isMacProtectedPath(candidate, root, "darwin")
  );
  const run = vi.spyOn(command, "runCommand");
  expect((await info("~/Documents")).body).toBe(
    facts(protectedPath, false, false, false, true)
  );
  expect((await complete("~/Documents/v")).body).toBe(
    '{"completions":[],"privacyRestricted":true}'
  );
  expect(run).not.toHaveBeenCalled();
});

it("completes directories using main's filtering, ordering, limit and tilde spelling", async () => {
  const names = Array.from(
    { length: 24 },
    (_, n) => "Alpha" + String(n).padStart(2, "0")
  );
  for (const name of [...names, ".hidden"]) await mkdir(path.join(home, name));
  await symlink(path.join(home, names[0]!), path.join(home, "ALink"));
  await writeFile(path.join(home, "AFile"), "fixture");
  const result = (completions: string[]) =>
    JSON.stringify({ completions, privacyRestricted: false });
  expect((await complete("relative/")).body).toBe('{"completions":[]}');
  expect((await complete(" ~/aLp ")).body).toBe(
    result(names.slice(0, 20).map((name) => "~/" + name))
  );
  expect((await complete(home + "/")).body).toBe(
    result(names.slice(0, 20).map((name) => path.join(home, name)))
  );
  expect((await complete("~/.h")).body).toBe(result(["~/.hidden"]));
  expect((await complete("~/absent/")).body).toBe(result([]));
});

it("orders repository heads and retains command failures", async () => {
  const run = vi.spyOn(command, "runCommand").mockResolvedValueOnce({
    exitCode: 0,
    stdout:
      "aaa\trefs/heads/topic\naaa\trefs/heads/master\naaa\trefs/heads/alpha\naaa\trefs/heads/main\n",
    stderr: "",
  });
  run.mockResolvedValueOnce({
    exitCode: 0,
    stdout: "origin/master",
    stderr: "",
  });
  expect(await listLocalRemoteBranches(" ~ ".trim())).toEqual({
    branches: ["master", "alpha", "main", "topic"],
  });
  expect(run).toHaveBeenCalledWith(
    "git",
    ["-C", home, "ls-remote", "--heads", "origin"],
    { timeoutMs: 15000 }
  );
  run.mockRejectedValueOnce(new Error("fixture unavailable"));
  await expect(listLocalRemoteBranches(home)).rejects.toThrow(
    "fixture unavailable"
  );
});
