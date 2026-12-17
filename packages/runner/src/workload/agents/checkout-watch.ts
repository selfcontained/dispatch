import { watch } from "node:fs";
import { runnerEmbedding } from "../../embedding.js";
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  execFile,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";

type Close = () => void;
type Open = (root: string, changed: () => void, closed: () => void) => Close;

/** One OS watch per checkout, even if a reviewer and author both have it open. */
export class SharedCheckoutWatches {
  private readonly roots = new Map<
    string,
    { listeners: Map<() => void, () => void>; close: Close }
  >();
  constructor(private readonly open: Open) {}
  subscribe(root: string, changed: () => void, closed: () => void): Close {
    let group = this.roots.get(root);
    if (!group) {
      const listeners = new Map([[changed, closed]]);
      group = { listeners, close: () => {} };
      this.roots.set(root, group);
      group.close = this.open(
        root,
        () => {
          for (const notify of listeners.keys()) notify();
        },
        () => {
          if (this.roots.get(root) !== group) return;
          this.roots.delete(root);
          for (const end of listeners.values()) end();
        }
      );
    } else group.listeners.set(changed, closed);
    return () => {
      group.listeners.delete(changed);
      if (!group.listeners.size && this.roots.get(root) === group) {
        this.roots.delete(root);
        group.close();
      }
    };
  }
}

const ignored = (name: string) =>
  name
    .split("/")
    .some(
      (part) =>
        part === "node_modules" ||
        runnerEmbedding().excludedDirectories.includes(part)
    ) || /(^|\/)\.git\/(objects(\/|$)|logs(\/|$)|.*\.lock$)/.test(name);

/** Metadata-only fallback scan, also used by performance validation. */
export async function checkoutWatchMetadata(root: string, recursive: boolean) {
  // Git collapses ignored build trees, without parsing ignore rules ourselves.
  const ignoredOutput = recursive
    ? await new Promise<string>((resolve) => {
        execFile(
          "git",
          [
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
          ],
          { cwd: root, timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
          (error, stdout) => resolve(error ? "" : stdout)
        );
      })
    : "";
  const ignoredPaths = new Set(
    ignoredOutput
      .split("\0")
      .filter(Boolean)
      .map((name) => name.replace(/\/$/, ""))
  );
  let files = 0;

  async function scan(
    directory: string,
    recursive: boolean,
    entries: string[] = []
  ): Promise<string[]> {
    const children = await readdir(directory, { withFileTypes: true }).catch(
      (error) => {
        if (directory === root) throw error;
        return [];
      }
    );
    for (const child of children) {
      const file = path.join(directory, child.name);
      if (
        ignored(path.relative(root, file)) ||
        ignoredPaths.has(path.relative(root, file))
      )
        continue;
      const entry = await lstat(file).catch(() => null);
      if (!entry) continue;
      if (!entry.isDirectory()) files++;
      entries.push(
        `${file}:${entry.ino}:${entry.mtimeMs}:${entry.ctimeMs}:${entry.size}`
      );
      if (recursive && child.isDirectory()) await scan(file, true, entries);
    }
    return entries;
  }
  const entries = await scan(root, recursive);
  return {
    files,
    entries: entries.length,
    signature: entries.sort().join("\n"),
  };
}

/** Run in the native process or the Linux workload account. Never recursively
 * watch an arbitrary non-repository cwd (it may be a user's home directory). */
export const watchCheckout: Open = (root, changed, closed) => {
  let stopped = false;
  let watcher: ReturnType<typeof watch> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  async function poll(
    recursive: boolean,
    previous?: string,
    idleMs = 1000
  ): Promise<void> {
    try {
      const began = performance.now();
      const { signature: current } = await checkoutWatchMetadata(
        root,
        recursive
      );
      if (stopped) return;
      if (current !== previous) changed();
      const next = current === previous ? Math.min(30_000, idleMs * 2) : 1000;
      const interval = Math.min(
        30_000,
        Math.max(next, (performance.now() - began) * 20)
      );
      pollTimer = setTimeout(
        () => void poll(recursive, current, interval),
        interval
      );
      pollTimer.unref();
    } catch {
      if (!stopped) {
        close();
        closed();
      }
    }
  }
  function unavailableWatch(error: unknown, recursive: boolean) {
    // Bun 1.3.13 on Linux opens files even for a non-recursive watch; one
    // unreadable file kills it. Resource exhaustion also prevents watching.
    // Poll metadata without reading file contents in either case.
    if (
      ["EACCES", "EPERM", "ENOSPC", "EMFILE"].includes(
        (error as NodeJS.ErrnoException)?.code ?? ""
      )
    ) {
      watcher?.close();
      if (!polling && !stopped) {
        polling = true;
        console.warn(
          `Checkout watch fell back to metadata polling for ${root}: ${(error as NodeJS.ErrnoException).code}`
        );
        void poll(recursive);
      }
    } else {
      close();
      closed();
    }
  }
  const close = () => {
    stopped = true;
    watcher?.close();
    clearTimeout(timer);
    clearTimeout(pollTimer);
  };
  void stat(path.join(root, ".git"))
    .then(
      () => true,
      () => false
    )
    .then((recursive) => {
      if (stopped) return;
      try {
        watcher = watch(root, { recursive, persistent: false }, (_, name) => {
          if (name && ignored(String(name))) return;
          if (!timer)
            timer = setTimeout(() => {
              timer = undefined;
              changed();
            }, 450);
        });
        changed(); // Reconcile edits during asynchronous watch setup.
        watcher.once("error", (error) => unavailableWatch(error, recursive));
      } catch (error) {
        unavailableWatch(error, recursive);
      }
    });
  return close;
};

export function childWatch(
  child: ChildProcessWithoutNullStreams,
  changed: () => void,
  closed: () => void
): Close {
  child.stdout.on("data", changed);
  child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  child.stdin.on("error", () => {});
  let closing = false;
  child.on("error", () => {});
  child.once("close", () => {
    if (!closing) closed();
  });
  return () => {
    closing = true;
    child.stdin.end();
    child.kill();
  };
}

export function runCheckoutWatchCli(cwd: string) {
  const close = watchCheckout(
    cwd,
    () => process.stdout.write("1\n"),
    () => process.exit(1)
  );
  // The root supervisor closing its pipe (including on a crash) releases the watcher.
  process.stdin
    .on("end", () => {
      close();
      process.exit(0);
    })
    .resume();
}
