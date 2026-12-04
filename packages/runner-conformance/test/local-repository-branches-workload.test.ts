import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { startTestLocalRunner } from "./helpers/local-runner-child.js";
import { enrolledCheckouts } from "../../runner/src/workload/agents/remote/checkout-operations.js";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
it("lists folderless repository branches through actual Local and enrolled workers", async () => {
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
  // The enrolled adapter runs the actual runner-worker Git entry under its
  // workload environment; no Local child or Git result is mocked here.
  const entry = path.join(root, "worker.ts");
  const worker = new URL(
    "../../runner/src/workload/agents/checkout-worker.ts",
    import.meta.url
  ).href;
  await writeFile(
    entry,
    `import { runCheckoutWorker } from ${JSON.stringify(worker)}; await runCheckoutWorker(process.argv.slice(2), { launchProbes: {} as never });`
  );
  expect(
    JSON.parse(
      execFileSync("bun", [entry, "workspace.defaultBranch"], {
        env,
        input: JSON.stringify([source]),
        encoding: "utf8",
        timeout: 10_000,
      })
    )
  ).toEqual({ data: "master" });
  const enrolled = enrolledCheckouts(
    {} as never,
    {
      run: async (op: string, cwd: string | null, input: unknown) =>
        execFileSync("bun", [entry, op, ...(cwd ? [cwd] : [])], {
          env,
          input: JSON.stringify(input),
          encoding: "utf8",
          timeout: 10_000,
        }),
    } as never,
    new AbortController().signal
  );
  const expected = { branches: ["develop", "master"], defaultBranch: "master" };
  expect(
    await child.session.call("git.branches", { target: { repository } })
  ).toEqual(expected);
  expect(
    await enrolled.calls["git.branches"]({ target: { repository } })
  ).toEqual(expected);
  expect(
    await child.session.call("git.defaultBranch", { target: { repository } })
  ).toEqual({ branch: "master", currentBranch: null });
  expect(existsSync(path.join(hosts, "repositories"))).toBe(false);
});
