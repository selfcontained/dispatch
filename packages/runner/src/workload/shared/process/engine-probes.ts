import { spawn } from "node:child_process";

const lifetime = new AbortController();
const pending = new Set<Promise<ProbeResult>>();
type ProbeResult = { code: number | null; stdout: string; spawnError?: string };

/** Read-only probes own a process group, never the runner's process group. */
export function runEngineProbe(
  bin: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    onChunk?: (text: string) => void;
  }
): Promise<ProbeResult> {
  if (lifetime.signal.aborted)
    return Promise.resolve({ code: null, stdout: "", spawnError: "ABORT_ERR" });
  const result = new Promise<ProbeResult>((resolve) => {
    const grouped = process.platform !== "win32";
    const child = spawn(bin, args, {
      env: options.env,
      detached: grouped,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let done = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const kill = () => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* The probe has already exited. */
      }
    };
    const finish = (value: ProbeResult) => {
      if (done) return;
      done = true;
      kill(); // A CLI launcher must not leave probe descendants behind either.
      clearTimeout(timeout);
      clearTimeout(deadline);
      lifetime.signal.removeEventListener("abort", abort);
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      resolve(value);
    };
    const abort = () => {
      kill();
      // Even an uninterruptible child cannot hold runner shutdown indefinitely.
      deadline ??= setTimeout(() => finish({ code: null, stdout }), 1_000);
    };
    const timeout = setTimeout(abort, options.timeoutMs);
    lifetime.signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      options.onChunk?.(String(chunk));
    });
    child.stderr.on("data", (chunk) => options.onChunk?.(String(chunk)));
    child.once("error", (error: NodeJS.ErrnoException) =>
      finish({ code: null, stdout, spawnError: error.code })
    );
    child.once("close", (code) => finish({ code, stdout }));
  });
  pending.add(result);
  void result.then(
    () => pending.delete(result),
    () => pending.delete(result)
  );
  return result;
}

/** Shared shutdown path for local, enrolled, and workload-worker processes. */
export async function stopEngineProbes(): Promise<void> {
  lifetime.abort();
  await Promise.allSettled([...pending]);
}

/** A handled stop drains its owner cleanup, then bounded probe cleanup. */
export function installEngineProbeShutdown(
  close: () => void | Promise<void>
): () => void {
  const handlers = (
    [
      ["SIGTERM", 0],
      ["SIGINT", 0],
      ["SIGHUP", 129],
    ] as const
  ).map(
    ([signal, code]) =>
      [
        signal,
        () => {
          void Promise.resolve()
            .then(close)
            .then(() => stopEngineProbes())
            .catch((error) => console.error("Runner shutdown failed:", error))
            .finally(() => process.exit(code));
        },
      ] as const
  );
  for (const [signal, handler] of handlers) process.once(signal, handler);
  return () => {
    for (const [signal, handler] of handlers)
      process.removeListener(signal, handler);
  };
}
