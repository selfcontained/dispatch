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
it("keeps reporting nested edits when a repository contains an unreadable file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runner-watch-"));
  await mkdir(path.join(root, ".git"));
  await mkdir(path.join(root, "nested"));
  await writeFile(path.join(root, "private"), "secret", { mode: 0 });
  await writeFile(path.join(root, "nested/file"), "before");
  const changed = vi.fn();
  const closed = vi.fn();
  const stop = watchCheckout(root, changed, closed);
  try {
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), {
      timeout: 3000,
    });
    changed.mockClear();
    await writeFile(path.join(root, "nested/file"), "after");
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), {
      timeout: 3000,
    });
    expect(closed).not.toHaveBeenCalled();
  } finally {
    stop();
    await chmod(path.join(root, "private"), 0o600);
    await rm(root, { recursive: true, force: true });
  }
});

it("falls back to metadata polling after an unreadable-file watch error", async () => {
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
      watcher.emit(
        "error",
        Object.assign(new Error("private"), { code: "EACCES" })
      )
    );
    return watcher;
  });
  const changed = vi.fn(),
    closed = vi.fn();
  const stop = watchCheckout(root, changed, closed);
  try {
    await vi.waitFor(() => expect(watcher.close).toHaveBeenCalled());
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    changed.mockClear();
    await writeFile(path.join(root, "nested/file"), "after");
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), {
      timeout: 3000,
    });
    expect(closed).not.toHaveBeenCalled();
  } finally {
    stop();
    await chmod(path.join(root, "private"), 0o600);
    await rm(root, { recursive: true, force: true });
  }
});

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
