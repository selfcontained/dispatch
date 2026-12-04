import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, it, expect } from "vitest";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  runCommand,
  type CommandRunner,
} from "../src/workload/shared/lib/run-command.js";
import {
  DefaultBranchFiles,
  DEFAULT_BRANCH_REFRESH_MS,
} from "../src/workload/agents/default-branch-files.js";
let directory: string,
  remote: string,
  author: string,
  checkout: string,
  worktree: string;
let now: number, fetches: number, rejectFetch: boolean;
const git = async (cwd: string, ...args: string[]) =>
  (await runCommand("git", ["-C", cwd, ...args])).stdout;
const runner: CommandRunner = async (command, args, options) => {
  if (args.includes("fetch")) {
    fetches++;
    if (rejectFetch) throw new Error("offline");
  }
  return runCommand(command, args, options);
};
async function publish(body: string, name = "builder") {
  await mkdir(path.join(author, ".agents/personas"), { recursive: true });
  await writeFile(
    path.join(author, `.agents/personas/${name}.md`),
    `---\nname: ${name}\ntype: task\n---\n${body}`
  );
  await git(author, "add", ".");
  await git(author, "commit", "-m", body);
  await git(author, "push", "origin", "trunk");
}
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "persona-catalog-"));
  remote = path.join(directory, "remote.git");
  author = path.join(directory, "author");
  checkout = path.join(directory, "checkout");
  worktree = path.join(directory, "worktree");
  await git(directory, "init", "--bare", "--initial-branch=trunk", remote);
  await git(directory, "clone", remote, author);
  await git(author, "config", "user.email", "test@example.com");
  await git(author, "config", "user.name", "Test");
  await git(author, "commit", "--allow-empty", "-m", "initial");
  await git(author, "push", "origin", "trunk");
  await git(directory, "clone", remote, checkout);
  await git(checkout, "worktree", "add", "-b", "feature", worktree);
  now = Date.now();
  fetches = 0;
  rejectFetch = false;
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it("reads remote default HEAD without updating either checkout, branches, index, or FETCH_HEAD", async () => {
  await publish("remote instructions");
  const before = await git(checkout, "rev-parse", "HEAD");
  const cache = new DefaultBranchFiles(runner, () => now);
  const result = await cache.get(checkout, [".agents/personas"], true);
  expect(result.files[0].content).toBe(
    "---\nname: builder\ntype: task\n---\nremote instructions"
  );
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(before);
  expect(await git(worktree, "rev-parse", "HEAD")).toBe(before);
  expect(await git(checkout, "rev-parse", "refs/remotes/origin/trunk")).toBe(
    before
  );
  expect(await git(checkout, "status", "--porcelain")).toBe("");
  await expect(
    readFile(path.join(checkout, ".git/FETCH_HEAD"))
  ).rejects.toThrow();
  expect(fetches).toBe(1);
});
it("coalesces concurrent worktrees and persists cooldown across service instances", async () => {
  await publish("one");
  const first = new DefaultBranchFiles(runner, () => now);
  await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      first.get(i % 2 ? checkout : worktree, [".agents/personas"], true)
    )
  );
  expect(fetches).toBe(1);
  await new DefaultBranchFiles(runner, () => now).get(
    worktree,
    [".agents/personas"],
    true
  );
  expect(fetches).toBe(1);
  await publish("two");
  now += DEFAULT_BRANCH_REFRESH_MS + 1;
  const next = await new DefaultBranchFiles(runner, () => now).get(
    checkout,
    [".agents/personas"],
    true
  );
  expect(next.files[0].content).toBe(
    "---\nname: builder\ntype: task\n---\ntwo"
  );
  expect(fetches).toBe(2);
});
it("uses a disk lock across independent service instances", async () => {
  await publish("shared");
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delayed: CommandRunner = async (command, args, options) => {
    if (args.includes("fetch")) {
      entered();
      await held;
    }
    return runner(command, args, options);
  };
  const first = new DefaultBranchFiles(delayed, () => now);
  const second = new DefaultBranchFiles(runner, () => now);
  const refreshing = first.get(checkout, [".agents/personas"], true);
  await started;
  try {
    const result = await second.get(worktree, [".agents/personas"], false);
    expect(result.refreshing).toBe(true);
    expect(fetches).toBe(0);
  } finally {
    release();
  }
  await refreshing;
  expect(
    (await second.get(worktree, [".agents/personas"], true)).files[0].content
  ).toBe("---\nname: builder\ntype: task\n---\nshared");
  expect(fetches).toBe(1);
});
it("does not reuse definitions after origin changes", async () => {
  await publish("first origin");
  const cache = new DefaultBranchFiles(runner, () => now);
  await cache.get(checkout, [".agents/personas"], true);
  const other = path.join(directory, "other.git");
  await git(directory, "init", "--bare", "--initial-branch=trunk", other);
  await git(checkout, "remote", "set-url", "origin", other);
  const result = await cache.get(checkout, [".agents/personas"], true);
  expect(result.files).toEqual([]);
  expect(result.diagnostics).toContainEqual({
    code: "refresh",
    fileIndex: result.files.length,
  });
  expect(fetches).toBe(2);
});
it("serves last good definitions during refresh and backs off failures across restarts", async () => {
  await publish("retained");
  const cache = new DefaultBranchFiles(runner, () => now);
  await cache.get(checkout, [".agents/personas"], true);
  rejectFetch = true;
  now += DEFAULT_BRANCH_REFRESH_MS + 1;
  const stale = await cache.get(checkout, [".agents/personas"], false);
  expect(stale.files[0].content).toBe(
    "---\nname: builder\ntype: task\n---\nretained"
  );
  expect(stale.refreshing).toBe(true);
  const failed = await cache.get(checkout, [".agents/personas"], true);
  expect(failed.files[0].content).toBe(
    "---\nname: builder\ntype: task\n---\nretained"
  );
  expect(failed.diagnostics).toContainEqual({
    code: "refresh",
    fileIndex: failed.files.length,
  });
  now += DEFAULT_BRANCH_REFRESH_MS + 1;
  await new DefaultBranchFiles(runner, () => now).get(
    checkout,
    [".agents/personas"],
    true
  );
  expect(fetches).toBe(2);
  now += DEFAULT_BRANCH_REFRESH_MS + 1;
  await new DefaultBranchFiles(runner, () => now).get(
    checkout,
    [".agents/personas"],
    true
  );
  expect(fetches).toBe(3);
});
it("returns definition text and the position of each file diagnostic", async () => {
  await publish("valid", "c-valid");
  await writeFile(
    path.join(author, ".agents/personas/a-invalid.md"),
    "---\ntype: typo\n---\nbad"
  );
  await symlink("c-valid.md", path.join(author, ".agents/personas/b-link.md"));
  await git(author, "add", ".");
  await git(author, "commit", "-m", "ordered invalid fixtures");
  await git(author, "push");
  const reply = await new DefaultBranchFiles(runner, () => now).get(
    checkout,
    [".agents/personas"],
    true
  );
  expect(reply.files.map((file) => file.path)).toEqual([
    ".agents/personas/a-invalid.md",
    ".agents/personas/c-valid.md",
  ]);
  expect(reply.diagnostics).toEqual([
    { code: "unsupported", path: ".agents/personas/b-link.md", fileIndex: 1 },
  ]);
});

it("the enrolled worker reads definitions and reports a symlink in listing order", async () => {
  await publish("valid", "c-valid");
  await writeFile(
    path.join(author, ".agents/personas/a-invalid.md"),
    "---\ntype: typo\n---\nbad"
  );
  await symlink("c-valid.md", path.join(author, ".agents/personas/b-link.md"));
  await git(author, "add", ".");
  await git(author, "commit", "-m", "worker parser fixtures");
  await git(author, "push");
  const reply = await new Promise<{
    data: { files: Array<{ path: string }>; diagnostics: unknown[] };
  }>((resolve, reject) => {
    const worker = execFile(
      "bun",
      [
        "--no-env-file",
        fileURLToPath(
          new URL("./fixtures/runner-program-entry.ts", import.meta.url)
        ),
        "runner-worker",
        "read",
        checkout,
      ],
      { maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else {
          try {
            resolve(JSON.parse(stdout));
          } catch (parseError) {
            reject(parseError);
          }
        }
      }
    );
    worker.stdin!.end(
      JSON.stringify({
        op: "checkout.defaultFiles",
        request: { dirs: [".agents/personas"], wait: true },
      })
    );
  });
  expect(reply.data.files.map((file) => file.path)).toEqual([
    ".agents/personas/a-invalid.md",
    ".agents/personas/c-valid.md",
  ]);
  expect(reply.data.diagnostics).toEqual([
    { code: "unsupported", path: ".agents/personas/b-link.md", fileIndex: 1 },
  ]);
});

it("does not fetch without an origin", async () => {
  await git(checkout, "remote", "remove", "origin");
  expect(
    await new DefaultBranchFiles(runner).get(
      checkout,
      [".agents/personas"],
      true
    )
  ).toMatchObject({ hasOrigin: false, files: [] });
  expect(fetches).toBe(0);
});
