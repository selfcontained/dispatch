import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createCheckoutWorkload } from "../src/workload/agents/checkout-worker.js";
import {
  checkoutRevision,
  listedFiles,
} from "../src/workload/shared/git/checkout-revision.js";

// Every edit below changes a file's size, so no case depends on how finely
// the filesystem records modification times.
let root: string;
let checkout: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=test",
      "-c",
      "user.email=t@example.test",
      ...args,
    ],
    { stdio: "pipe" }
  )
    .toString()
    .trim();
const write = async (file: string, content: string) => {
  await mkdir(path.dirname(path.join(checkout, file)), { recursive: true });
  await writeFile(path.join(checkout, file), content);
};
const revision = async () => {
  const value = await checkoutRevision(checkout);
  expect(value).toMatch(/^[0-9a-f]{32}$/);
  return value;
};
/** Applies a change and reports whether the revision noticed it. */
const changes = async (change: () => Promise<unknown> | unknown) => {
  const before = await revision();
  await change();
  return (await revision()) !== before;
};

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "checkout-revision-"));
  git(root, "init", "--quiet", "--initial-branch=main");
  await writeFile(path.join(root, ".gitignore"), "node_modules/\n.env\n");
  await writeFile(path.join(root, "tracked.txt"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "base");
  // A linked worktree: its Git directory lives outside the checkout.
  checkout = path.join(root, "worktree");
  git(root, "worktree", "add", "--quiet", "-b", "feature", checkout, "main");
  // As Dispatch creates them: the branch tracks the one it was cut from.
  git(checkout, "branch", "--quiet", "--set-upstream-to=main");
  await write("node_modules/dep/index.js", "module.exports = 1;\n");
  await write(".env", "A=1\n");
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

it("holds while nothing changes", async () => {
  expect(await changes(() => {})).toBe(false);
});

it("notices edits to tracked, dirty, untracked and ignored files", async () => {
  expect(await changes(() => write("tracked.txt", "one\ntwo\n"))).toBe(true);
  // Already dirty, and the same number of lines as before.
  expect(await changes(() => write("tracked.txt", "one\nthree\n"))).toBe(true);
  expect(await changes(() => write("new.txt", "new\n"))).toBe(true);
  expect(await changes(() => write("fresh/a.txt", "a\n"))).toBe(true);
  expect(await changes(() => write("fresh/b.txt", "b\n"))).toBe(true);
  expect(await changes(() => write(".env", "A=1\nB=2\n"))).toBe(true);
});

it("holds through a sibling's commit and ref moves in the shared repository", async () => {
  // The repository's own checkout commits to the branch this one tracks and
  // compares to, while this one still sits level with it.
  expect(
    await changes(() =>
      git(root, "commit", "--quiet", "--allow-empty", "-m", "sibling")
    )
  ).toBe(false);
  expect(
    await changes(() =>
      git(root, "update-ref", "refs/remotes/origin/main", "main")
    )
  ).toBe(false);
});

it("notices a commit made in the checkout", async () => {
  expect(
    await changes(() =>
      git(checkout, "commit", "--quiet", "--allow-empty", "-m", "empty")
    )
  ).toBe(true);
});

it("follows the comparison point through the stats read, and nothing else", async () => {
  const read = async (base: string) =>
    (
      (await createCheckoutWorkload().run(
        "checkout.stats",
        {
          directory: checkout,
          request: { base, uncommitted: true, exclude: [] },
        },
        {}
      )) as { revision?: string } | null
    )?.revision;
  const forkPoint = git(checkout, "merge-base", "HEAD", "main");
  git(root, "branch", "--force", "fork", forkPoint);
  git(root, "branch", "--force", "tip", git(checkout, "rev-parse", "HEAD"));

  const againstMain = await read("main");
  expect(againstMain).toMatch(/^[0-9a-f]{32}$/);
  expect(await read("main")).toBe(againstMain);
  // Same comparison point under another name.
  expect(await read("fork")).toBe(againstMain);
  // The base moves on, but the point this checkout forked from does not.
  git(root, "commit", "--quiet", "--allow-empty", "-m", "base moves on");
  expect(await read("main")).toBe(againstMain);
  // A different comparison point is a different diff.
  expect(await read("tip")).not.toBe(againstMain);
});

it("ignores writes inside an ignored directory", async () => {
  expect(
    await changes(() =>
      write("node_modules/dep/extra.js", "module.exports = 2;\n")
    )
  ).toBe(false);
});

it("reads beside a held index lock without touching it", async () => {
  const lock = path.join(
    git(checkout, "rev-parse", "--absolute-git-dir"),
    "index.lock"
  );
  await writeFile(lock, "held");
  try {
    await revision();
    expect(await readFile(lock, "utf8")).toBe("held");
  } finally {
    await rm(lock);
  }
});

it("has no revision outside a repository", async () => {
  const plain = await mkdtemp(path.join(tmpdir(), "checkout-revision-plain-"));
  try {
    expect(await checkoutRevision(plain)).toBeUndefined();
  } finally {
    await rm(plain, { recursive: true, force: true });
  }
});

it("lists files from every record kind and skips collapsed directories", () => {
  const status = [
    "# branch.oid abc",
    "1 .M N... 100644 100644 100644 aaa bbb with space.txt",
    "2 R. N... 100644 100644 100644 aaa bbb R100 renamed to.txt",
    "? looks like a record",
    "u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.txt",
    "? untracked.txt",
    "! .env",
    "! node_modules/",
    "",
  ].join("\0");
  expect(listedFiles(status)).toEqual([
    "with space.txt",
    "renamed to.txt",
    "conflict.txt",
    "untracked.txt",
    ".env",
  ]);
});
