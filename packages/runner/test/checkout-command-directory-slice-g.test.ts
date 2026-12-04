import { spawn } from "node:child_process";
import { realpathSync, renameSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { createCheckoutWorkload } from "../src/workload/agents/checkout-worker.js";
vi.mock("node:child_process", async (load) => {
  const actual = await load<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
it("spawns in the validated directory when its selected alias resolves elsewhere at launch", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "command-cwd-g-"));
  const selected = path.join(root, "selected"),
    original = path.join(root, "original"),
    replacement = path.join(root, "replacement"),
    next = path.join(root, "next");
  try {
    await mkdir(original);
    await writeFile(path.join(original, "manifest"), "{}");
    await symlink(original, selected);
    await mkdir(replacement);
    await symlink(replacement, next);
    const expected = await realpath(original);
    const workload = createCheckoutWorkload();
    const file = await workload.run(
      "checkout.read",
      {
        directory: selected,
        request: {
          path: "manifest",
          mode: "native",
          encoding: "utf8",
          maxBytes: null,
          bindRoot: true,
        } as never,
      },
      {}
    );
    let directory: string | undefined;
    const observed = new Error("Observed spawn");
    vi.mocked(spawn).mockImplementationOnce((_bin, _args, options) => {
      renameSync(next, selected);
      if (typeof options.cwd === "string")
        directory = realpathSync(options.cwd);
      throw observed;
    });
    await expect(
      workload.run(
        "checkout.exec",
        {
          directory: selected,
          selector: "launch",
          request: {
            guard: { root: file!.root!, identity: file!.rootIdentity! },
            argv: ["true"],
            env: {},
            timeoutMs: null,
            maxOutput: null,
            shell: "direct",
          },
        },
        {}
      )
    ).rejects.toThrow(observed.message);
    expect(directory).toBe(expected);
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});
