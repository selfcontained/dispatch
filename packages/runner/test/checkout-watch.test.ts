import { watch } from "node:fs";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  checkoutWatchMetadata,
  watchCheckout,
} from "../src/workload/agents/checkout-watch.js";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, watch: vi.fn(actual.watch) };
});
it.each(["EACCES", "EPERM", "ENOSPC", "EMFILE"])(
  "polls nested edits after watch fails with %s",
  async (code) => {
    const root = await mkdtemp(path.join(tmpdir(), "runner-watch-poll-"));
    await mkdir(path.join(root, ".git"));
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "private"), "secret", { mode: 0 });
    await writeFile(path.join(root, "nested/file"), "before");
    class PermissionWatcher extends EventEmitter {
      close = vi.fn();
      ref() {
        return this;
      }
      unref() {
        return this;
      }
    }
    const watcher = new PermissionWatcher();
    vi.mocked(watch).mockImplementationOnce(() => {
      setImmediate(() =>
        watcher.emit("error", Object.assign(new Error("private"), { code }))
      );
      return watcher;
    });
    const changed = vi.fn(),
      closed = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = watchCheckout(root, changed, closed);
    try {
      await vi.waitFor(() => expect(watcher.close).toHaveBeenCalled());
      await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2), {
        timeout: 10_000,
      });
      changed.mockClear();
      await writeFile(path.join(root, "nested/file"), "after");
      // Skip the adaptive delay while retaining real filesystem I/O.
      await vi.advanceTimersToNextTimerAsync();
      await vi.waitFor(() => expect(changed).toHaveBeenCalled(), {
        timeout: 10_000,
      });
      expect(closed).not.toHaveBeenCalled();
    } finally {
      stop();
      vi.useRealTimers();
      await chmod(path.join(root, "private"), 0o600);
      await rm(root, { recursive: true, force: true });
    }
  }
);

it("omits Git-ignored build trees from fallback snapshots", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runner-watch-ignore-"));
  try {
    execFileSync("git", ["init", "-q", root]);
    await writeFile(path.join(root, ".gitignore"), "build/\n");
    await mkdir(path.join(root, "build"));
    await writeFile(path.join(root, "build/output"), "before");
    const before = await checkoutWatchMetadata(root, true);
    await writeFile(path.join(root, "build/output"), "after");
    const after = await checkoutWatchMetadata(root, true);
    expect(after.signature).toBe(before.signature);
    expect(after.signature).not.toContain("build/output");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
