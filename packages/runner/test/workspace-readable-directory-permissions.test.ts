import { mkdir, mkdtemp, realpath, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolvePath } from "../src/workload/agents/workspace.js";
it.skipIf(process.getuid?.() === 0)(
  "resolves a mode-zero directory that the account may stat and canonicalize under Node",
  async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "workspace-mode-zero-"))
    );
    const sealed = path.join(root, "sealed");
    await mkdir(sealed, { mode: 0 });
    try {
      expect(await resolvePath(sealed, async () => "")).toMatchObject({
        resolvedPath: sealed,
        canonicalPath: sealed,
        exists: true,
        isDirectory: true,
      });
    } finally {
      await chmod(sealed, 0o755);
      await rm(root, { recursive: true, force: true });
    }
  }
);
