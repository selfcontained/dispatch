import { Readable } from "node:stream";
import { vi } from "vitest";

/** Exercise a CLI envelope over memory stdio; executable packaging is native-only. */
export async function runInProcessCli(run: () => Promise<void>, input: string) {
  const previousExit = process.exitCode;
  process.exitCode = undefined;
  const stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  const stdin = vi
    .spyOn(process, "stdin", "get")
    .mockReturnValue(
      Readable.from([Buffer.from(input)]) as typeof process.stdin
    );
  const capture = (chunks: Buffer[]) =>
    ((chunk: string | Uint8Array, encoding?: unknown, done?: unknown) => {
      chunks.push(Buffer.from(chunk));
      const callback = typeof encoding === "function" ? encoding : done;
      if (typeof callback === "function") queueMicrotask(() => callback());
      return true;
    }) as typeof process.stdout.write;
  const out = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(capture(stdout));
  const err = vi
    .spyOn(process.stderr, "write")
    .mockImplementation(capture(stderr));
  try {
    await run();
    return {
      status: Number(process.exitCode ?? 0),
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
    };
  } finally {
    stdin.mockRestore();
    out.mockRestore();
    err.mockRestore();
    process.exitCode = previousExit;
  }
}

export async function inProcessCommandOutput(
  cwd: string,
  session: string,
  input: unknown,
  send: (
    name: "stdout" | "stderr",
    source: Readable,
    signal: AbortSignal
  ) => Promise<void>,
  signal: AbortSignal
) {
  const { runCheckoutCommandCli } =
    await import("../../src/workload/agents/remote/checkout-command.js");
  const { checkoutWorkerStderr } =
    await import("../../src/workload/agents/checkout-command-executor.js");
  const reply = await runInProcessCli(
    () => runCheckoutCommandCli(cwd, session, undefined, undefined),
    JSON.stringify(input)
  );
  let trailer = "";
  const chunks: Buffer[] = [];
  for await (const chunk of checkoutWorkerStderr(
    Readable.from([Buffer.from(reply.stderr)]),
    (value) => {
      trailer = value;
    }
  ))
    chunks.push(chunk);
  const status = JSON.parse(trailer) as {
    exitCode?: number;
    error?: string;
    code?: "stale" | "too_large";
  };
  if (status.error) {
    const { RunnerCallError } =
      await import("@dispatch/runner-protocol/contract");
    throw new RunnerCallError({
      code: status.code ?? "failed",
      message: status.error,
    });
  }
  await Promise.all([
    send("stdout", Readable.from([Buffer.from(reply.stdout)]), signal),
    send("stderr", Readable.from(chunks), signal),
  ]);
  return { exitCode: status.exitCode!, truncated: false };
}
