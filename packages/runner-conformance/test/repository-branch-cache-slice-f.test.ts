import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, it, expect } from "vitest";
import { startTestLocalRunner } from "./helpers/local-runner-child.js";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
it("lists remote branches without a cache, then materializes it for definition reads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "repository-branches-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const remote = path.join(root, "remote.git");
  const hosts = path.join(root, "hosts");
  await mkdir(path.join(source, ".agents/personas"), { recursive: true });
  const persona =
    "---\nname: Repository reviewer\ndescription: Review repository work\ntype: review\n---\nReview the repository.\n";
  await writeFile(path.join(source, ".agents/personas/reviewer.md"), persona);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", source, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-q", "-b", "master");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-qm",
    "base",
    "--allow-empty"
  );
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-qm",
    "persona"
  );
  git("branch", "develop");
  git("clone", "-q", "--bare", source, remote);
  const repository = "https://github.com/fixture/branches";
  const config = path.join(root, "gitconfig");
  execFileSync("git", [
    "config",
    "--file",
    config,
    `url.file://${remote}.insteadOf`,
    repository,
  ]);
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const child = startTestLocalRunner(hosts, {
    env: { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" },
  });
  cleanups.push(() => child.stop());
  await child.ready();
  expect(
    (await child.session.call("git.branches", { target: { repository } }))
      .branches
  ).toEqual(["develop", "master"]);
  expect(
    await child.session.call("git.defaultBranch", { target: { repository } })
  ).toEqual({ branch: "master", currentBranch: null });
  expect(existsSync(path.join(hosts, "repositories"))).toBe(false);
  const files = await child.session.call("checkout.defaultFiles", {
    target: { repository },
    dirs: [".agents/personas"],
    wait: true,
  });
  expect(files.files).toEqual([
    { path: ".agents/personas/reviewer.md", content: persona },
  ]);
  expect(existsSync(path.join(hosts, "repositories"))).toBe(true);
});
