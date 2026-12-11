import { spawn } from "node:child_process";

/** FIFO open/write runs in an owned, bounded child: a missing reader must not
 * strand the test process's native filesystem thread during assertion cleanup. */
export function fifoWriter(path: string, timeoutMs = 10_000) {
  const child = spawn("sh", ["-c", 'exec cat > "$1"', "dispatch-fifo", path], {
    stdio: ["pipe", "ignore", "ignore"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `FIFO writer failed (${signal ?? code}); no reader or incomplete write`
            )
          )
    );
  });
  void done.catch(() => {});
  child.stdin.on("error", () => {});
  return {
    writeFile(data: string) {
      return Promise.race([
        new Promise<void>((resolve, reject) =>
          child.stdin.write(data, (error) =>
            error ? reject(error) : resolve()
          )
        ),
        done.then(() => {
          throw new Error("FIFO writer exited before its input completed");
        }),
      ]);
    },
    async close() {
      child.stdin.end();
      await done;
    },
    async dispose() {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await done.catch(() => {});
    },
  };
}
export async function writeFifo(
  path: string,
  data: string,
  timeoutMs = 10_000
) {
  const writer = fifoWriter(path, timeoutMs);
  try {
    await writer.writeFile(data);
    await writer.close();
  } finally {
    await writer.dispose();
  }
}
