import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { detectRepoIcon } from "../src/workload/shared/repo-icon.js";
it.each([
  [[], null],
  [["favicon.svg", "favicon.png"], "favicon.svg"],
  [
    ["assets/logo.png", "src/deep/icon.ico", "node_modules/x/logo.svg"],
    "src/deep/icon.ico",
  ],
  [[".dispatch/logo.png", "favicon.svg"], ".dispatch/logo.png"],
  [["a/b/c/d/e/logo.svg"], null],
  [["brand.svg", "my-logo-dark.png", "README.md"], "my-logo-dark.png"],
] as const)("pins host icon layout %j", async (files, expected) => {
  const root = await mkdtemp(path.join(tmpdir(), "host-icon-"));
  try {
    for (const file of files) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), "x");
    }
    expect(await detectRepoIcon(root)).toBe(expected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("finds ignored icons and applies the entry cap", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "host-icon-cap-"));
  try {
    execFileSync("git", ["init", "-q", root]);
    await writeFile(path.join(root, ".gitignore"), "assets/\n");
    await mkdir(path.join(root, "assets"));
    await writeFile(path.join(root, "assets/logo.svg"), "x");
    expect(await detectRepoIcon(root)).toBe("assets/logo.svg");
    await rm(path.join(root, "assets"), { recursive: true });
    await writeFile(path.join(root, "favicon.svg"), "x");
    for (let i = 0; i < 197; i++)
      await writeFile(path.join(root, `f${i}.txt`), "x");
    expect(await detectRepoIcon(root)).toBe("favicon.svg");
    await writeFile(path.join(root, "extra.txt"), "x");
    expect(await detectRepoIcon(root)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
