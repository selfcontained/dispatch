import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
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
import { afterEach, expect, it, vi } from "vitest";
import { createCheckoutWorkload } from "../src/workload/agents/checkout-worker.js";
vi.mock("node:child_process", async (load) => {
  const actual = await load<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      throw new Error("Unscripted checkout spawn");
    }),
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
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

it.each(["deadline", "cancel"] as const)(
  "handles checkout %s without leaving timed-out process groups running",
  async (mode) => {
    vi.useFakeTimers();
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "checkout-executor-"))
    );
    const controller = new AbortController();
    const child = Object.assign(new EventEmitter(), {
      pid: 44444,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    let groupAlive = true;
    const globalKill = vi
      .spyOn(process, "kill")
      .mockImplementation((_pid, signal) => {
        if (!groupAlive)
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        if (signal === "SIGKILL") groupAlive = false;
        return true;
      });
    const launched = Promise.withResolvers<void>();
    vi.mocked(spawn).mockImplementationOnce(() => {
      launched.resolve();
      return child as unknown as ReturnType<typeof spawn>;
    });
    try {
      await writeFile(path.join(root, "manifest"), "{}");
      const workload = createCheckoutWorkload();
      const file = await workload.run(
        "checkout.read",
        {
          directory: root,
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
      const pending = workload.run(
        "checkout.exec",
        {
          directory: root,
          selector: "launch",
          request: {
            guard: { root: file!.root!, identity: file!.rootIdentity! },
            argv: ["fixture", "run"],
            env: {},
            timeoutMs: mode === "deadline" ? 100 : null,
            maxOutput: null,
            shell: "direct",
          },
        },
        { signal: controller.signal }
      );
      void pending.catch(() => {});
      await launched.promise;
      expect(spawn).toHaveBeenLastCalledWith(
        "fixture",
        ["run"],
        expect.objectContaining({ cwd: root })
      );
      const rejected = expect(pending).rejects.toMatchObject({
        code: mode === "deadline" ? "timeout" : "cancelled",
      });
      if (mode === "cancel") controller.abort();
      else await vi.advanceTimersByTimeAsync(100);
      if (mode === "deadline") {
        expect(globalKill).toHaveBeenCalledWith(-44444, "SIGTERM");
        expect(spawn).toHaveBeenLastCalledWith(
          "fixture",
          ["run"],
          expect.objectContaining({ detached: true })
        );
        child.emit("close", 0);
        await vi.advanceTimersByTimeAsync(5_010);
        expect(globalKill).toHaveBeenCalledWith(-44444, "SIGKILL");
      } else {
        expect(globalKill).not.toHaveBeenCalled();
      }
      await rejected;
      expect(child.kill).not.toHaveBeenCalled();
      child.emit("close", 0);
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
      await rm(root, { recursive: true, force: true });
    }
  }
);
