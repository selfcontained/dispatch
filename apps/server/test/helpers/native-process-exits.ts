/** Native-only kernel process-exit observation: no sleeps or PID polling. */
import { spawn } from "node:child_process";
import { once } from "node:events";

const monitor = String.raw`
import json, os, select, selectors, sys
pids = [int(value) for value in sys.argv[1:]]
if sys.platform == 'darwin' or hasattr(select, 'kqueue'):
    queue = select.kqueue()
    changes = [select.kevent(pid, filter=select.KQ_FILTER_PROC,
        flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
        fflags=select.KQ_NOTE_EXIT) for pid in pids]
    queue.control(changes, 0, 0)
    print(json.dumps({'ready': True}), flush=True)
    remaining = set(pids)
    while remaining:
        for event in queue.control(None, len(remaining), None):
            if event.flags & select.KQ_EV_ERROR:
                raise OSError(event.data, 'Process-exit registration failed')
            if event.ident in remaining:
                remaining.remove(event.ident)
                print(json.dumps({'exited': event.ident}), flush=True)
    queue.close()
else:
    queue = selectors.DefaultSelector()
    for pid in pids:
        fd = os.pidfd_open(pid)
        queue.register(fd, selectors.EVENT_READ, pid)
    print(json.dumps({'ready': True}), flush=True)
    while queue.get_map():
        for key, _ in queue.select():
            queue.unregister(key.fd)
            os.close(key.fd)
            print(json.dumps({'exited': key.data}), flush=True)
    queue.close()
`;

/** Registers before returning, so the caller can then cause an owned exit. */
export async function observeNativeProcessExits(
  pids: number[],
  signal?: AbortSignal
) {
  if (
    new Set(pids).size !== pids.length ||
    pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 1)
  )
    throw new Error("Expected distinct owned process IDs");
  const child = spawn(
    "python3",
    ["-I", "-u", "-c", monitor, ...pids.map(String)],
    {
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  const closed = once(child, "close");
  const observed = new Set<number>();
  let ready!: () => void;
  let readyFailed!: (error: Error) => void;
  const registered = new Promise<void>((resolve, reject) => {
    ready = resolve;
    readyFailed = reject;
  });
  let done!: () => void;
  let doneFailed!: (error: Error) => void;
  const exited = new Promise<void>((resolve, reject) => {
    done = resolve;
    doneFailed = reject;
  });
  void registered.catch(() => {});
  void exited.catch(() => {});
  let pending = "",
    stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    pending += chunk;
    let end: number;
    while ((end = pending.indexOf("\n")) >= 0) {
      const value = JSON.parse(pending.slice(0, end));
      pending = pending.slice(end + 1);
      if (value.ready) ready();
      if (typeof value.exited === "number" && pids.includes(value.exited))
        observed.add(value.exited);
      if (observed.size === pids.length) done();
    }
  });
  void closed.then(
    ([code, signal]) => {
      if (code !== 0 || observed.size !== pids.length) {
        const error = new Error(
          `Kernel exit observer failed (${signal ?? code}): ${stderr}`
        );
        readyFailed(error);
        doneFailed(error);
      }
    },
    (error: Error) => {
      readyFailed(error);
      doneFailed(error);
    }
  );
  const abort = () => {
    const error =
      signal!.reason instanceof Error
        ? signal!.reason
        : new Error(String(signal!.reason));
    readyFailed(error);
    doneFailed(error);
    void close();
  };
  const close = async () => {
    signal?.removeEventListener("abort", abort);
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await closed.catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    await registered;
    return { observed, exited, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** A failure watchdog only; successful observations still come from the kernel. */
export function nativeDeadline(timeoutMs = 20_000) {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new Error("Native fixture did not finish before its cleanup deadline")
      ),
    timeoutMs
  );
  return {
    signal: controller.signal,
    wait: <T>(work: Promise<T>) => nativeWait(work, controller.signal),
    close: () => clearTimeout(timer),
  };
}
export function nativeWait<T>(
  work: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    );
    if (signal.aborted) abort();
  });
}
/** Stop every owned writer BEFORE joining inherited pipes; always dispose the observer. */
export async function cleanupNativeFixture(
  kill: () => void,
  closed: Promise<unknown>,
  observer?: { close(): Promise<void> }
) {
  try {
    kill();
    await closed;
  } finally {
    await observer?.close();
  }
}
