import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { expect, it } from "vitest";
import type { Req } from "@dispatch/runner-protocol/contract";
import { loadPersonas } from "../src/personas/loader.js";
import { startInProcessCheckoutRunner } from "./helpers/inprocess-checkout-runner.js";
it("restores controller-relative error spelling when the runner account has a different cwd", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "native-relative-child-"))
  );
  await mkdir(join(root, ".agents/personas"), { recursive: true });
  await symlink("missing", join(root, ".agents/personas/a.md"));
  await mkdir(join(root, "state"));
  await mkdir(join(root, "elsewhere"));
  const childCwd = join(root, "elsewhere");
  expect(childCwd).not.toBe(process.cwd());
  const child = await startInProcessCheckoutRunner({
    stateRoot: join(root, "state"),
  });
  const delegate = child.session.call;
  const peer = {
    ...child.session,
    call: (async (op, input, options) => {
      const canonical = (input as Req<"path.resolve">).canonical;
      if (op === "path.resolve" && canonical)
        return delegate(
          op,
          {
            ...input,
            canonical: canonical.map((value) => path.resolve(childCwd, value)),
          },
          options
        );
      return delegate(op, input, options);
    }) as typeof delegate,
  };

  try {
    expect(
      await peer.call("path.resolve", {
        path: childCwd,
        git: false,
        canonical: ["."],
      })
    ).toMatchObject({ canonical: [childCwd] });
    const relative = path.relative(process.cwd(), root);
    const warnings: string[] = [];
    expect(
      await loadPersonas(relative, warnings, { child: () => peer })
    ).toEqual([]);
    expect(warnings).toEqual([
      `Could not load persona .agents/personas/a.md: ENOENT: no such file or directory, open '${path.join(relative, ".agents/personas/a.md")}'`,
    ]);
    // A controller-relative target would accidentally resolve on this process's
    // cwd. Pin the actual requests so that regression still fails in memory.
    const reads = child.fixture.calls.filter(({ op }) =>
      op.startsWith("checkout.")
    );
    expect(reads.length).toBeGreaterThan(0);
    expect(
      reads.map(({ input }) => (input as { target: unknown }).target)
    ).toEqual(reads.map(() => ({ path: root })));
  } finally {
    await child.stop();

    await rm(root, { recursive: true, force: true });
  }
});
