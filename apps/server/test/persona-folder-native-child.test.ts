import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { expect, it } from "vitest";
import { loadPersonas } from "../src/personas/loader.js";
import { startPublicSessionRunner } from "./helpers/public-session-runner.js";
it("restores controller-relative error spelling when the child has a different cwd", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "native-relative-child-"))
  );
  await mkdir(join(root, ".agents/personas"), { recursive: true });
  await symlink("missing", join(root, ".agents/personas/a.md"));
  await mkdir(join(root, "state"));
  await mkdir(join(root, "elsewhere"));
  const childCwd = join(root, "elsewhere");
  expect(childCwd).not.toBe(process.cwd());
  const child = startPublicSessionRunner(join(root, "state"), {
    cwd: childCwd,
  });

  try {
    await child.session.call(
      "runner.describe",
      {},
      { wait: true, signal: AbortSignal.timeout(5000) }
    );
    expect(
      await child.session.call("path.resolve", {
        path: childCwd,
        git: false,
        canonical: ["."],
      })
    ).toMatchObject({ canonical: [childCwd] });
    const relative = path.relative(process.cwd(), root);
    const warnings: string[] = [];
    expect(
      await loadPersonas(relative, warnings, { child: () => child.session })
    ).toEqual([]);
    expect(warnings).toEqual([
      `Could not load persona .agents/personas/a.md: ENOENT: no such file or directory, open '${path.join(relative, ".agents/personas/a.md")}'`,
    ]);
  } finally {
    await child.stop();

    await rm(root, { recursive: true, force: true });
  }
});
