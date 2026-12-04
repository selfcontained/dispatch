import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { workspaceWorkload } from "../src/workload/agents/checkout-worker.js";
it.each(["missing", "relative-missing", "file", "git-error"])(
  "preserves Node's exact project-root producer error for %s",
  async (kind) => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "project-errors-g-"))
    );
    const input =
      kind === "relative-missing"
        ? path.relative(process.cwd(), path.join(root, "missing"))
        : path.join(root, kind === "git-error" ? "repo" : kind);
    try {
      await writeFile(path.join(root, "file"), "file");
      await mkdir(path.join(root, "repo"));
      execFileSync("git", ["init", "--quiet", path.join(root, "repo")]);
      if (kind === "git-error")
        vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
      const failure =
        kind === "file"
          ? new Error("Not a directory")
          : kind === "git-error"
            ? await promisify(execFile)(
                "git",
                [
                  "-C",
                  input,
                  "rev-parse",
                  "--path-format=absolute",
                  "--git-common-dir",
                ],
                { env: { ...process.env, LC_ALL: "C" } }
              ).catch((e: Error) => e)
            : await realpath(input).catch((e: Error) => e);
      expect(failure).toBeInstanceOf(Error);
      expect(
        (
          await workspaceWorkload.resolvePath(input, {
            git: false,
            projectRoot: true,
          })
        ).projectRootError
      ).toBe((failure as Error).message);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }
);
