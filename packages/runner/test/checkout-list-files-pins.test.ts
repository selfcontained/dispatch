import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { inspectCheckout } from "../src/workload/agents/checkout-inspection.js";
it("pins listFiles regular files, followed links, missing paths and Git metadata", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "list-pin-"));
  try {
    await mkdir(path.join(root, ".agents/personas"), { recursive: true });
    await mkdir(path.join(root, "src/deep"), { recursive: true });
    execFileSync("git", ["init", "-q", root]);
    await writeFile(path.join(root, ".agents/personas/review.md"), "r");
    await writeFile(path.join(root, "a.txt"), "a");
    await writeFile(path.join(root, "src/b.ts"), "b");
    await symlink(path.join(root, "a.txt"), path.join(root, "src/link.txt"));
    await symlink(
      path.join(root, "nowhere"),
      path.join(root, "src/dangling.txt")
    );
    for (const [dir, names] of Object.entries({
      ".agents/personas": ["review.md"],
      src: ["b.ts", "link.txt"],
      "src/deep": [],
      missing: [],
    })) {
      expect(
        await inspectCheckout(root, { kind: "listFiles", path: dir })
      ).toEqual({ kind: "listFiles", names });
    }
    await mkdir(path.join(root, "notes"));
    await writeFile(path.join(root, "notes/c.md"), "c");
    expect(
      await inspectCheckout(root, { kind: "listFiles", path: "notes" })
    ).toEqual({ kind: "listFiles", names: ["c.md"] });
    for (const dir of ["", "../outside", "src/../a", "./src", ".git"])
      await expect(
        inspectCheckout(root, { kind: "listFiles", path: dir })
      ).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
