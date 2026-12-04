import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  RunnerCallError,
  type RunnerError,
} from "@dispatch/runner-protocol/contract";
import { CommandOutput } from "@dispatch/runner-client/transport/local-socket";
import type { Handlers } from "../handlers.js";

type Receipt = { fingerprint: string; finishedAt?: number; result?: string };
type Result = { value?: unknown; error?: RunnerError };
const unknown = () =>
  new RunnerCallError({
    code: "unknown_outcome",
    message:
      "The request is recorded but its result is unavailable. It will not be executed again under this request ID.",
  });

/** The same retained-promise / expired-ID rule as EngineUpdateHost, with durable intent for process replacement. */
export class RetainedRequests {
  private readonly directory: string;
  private readonly pending = new Map<
    string,
    { fingerprint: string; promise: Promise<unknown> }
  >();
  private initialized?: Promise<void>;
  private count = 0;
  private retainedBytes = 0;
  private reservedBytes = 0;
  private lastPruned = 0;
  private pruning?: Promise<void>;
  constructor(
    private readonly root: string,
    private readonly options: {
      retentionMs?: number;
      maxRequestIds?: number;
      maxRetainedBytes?: number;
      write?: () => (() => void) | null;
    } = {}
  ) {
    this.directory = join(root, "request-results");
  }
  private async sync(path = this.directory) {
    const directory = await open(path, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  private initialize() {
    return (this.initialized ??= (async () => {
      await mkdir(join(this.directory, "results"), {
        recursive: true,
        mode: 0o700,
      });
      await this.sync(this.root);
      this.retainedBytes = (
        await readdir(join(this.directory, "results"))
      ).reduce((sum, name) => sum + this.resultBytes(name), 0);
      this.count = (await readdir(this.directory)).filter((name) =>
        name.endsWith(".json")
      ).length;
    })());
  }
  private resultBytes(name: string) {
    const match = /^[0-9]+-([0-9]+)-[a-f0-9]{64}\.json$/.exec(name);
    return match ? Number(match[1]) : 0;
  }
  private prune() {
    if (Date.now() - this.lastPruned < 60_000) return this.pruning;
    this.lastPruned = Date.now();
    return (this.pruning = (async () => {
      const directory = join(this.directory, "results");
      for (const name of await readdir(directory)) {
        const at = Number(name.split("-")[0]);
        if (
          Number.isFinite(at) &&
          Date.now() - at >= (this.options.retentionMs ?? 10 * 60_000)
        ) {
          await rm(join(directory, name), { force: true });
          this.retainedBytes = Math.max(
            0,
            this.retainedBytes - this.resultBytes(name)
          );
        }
      }
    })().finally(() => {
      this.pruning = undefined;
    }));
  }
  async result<T, I extends { requestId?: string }>(
    op: string,
    input: I,
    run: () => Promise<T>
  ): Promise<T> {
    if (!input.requestId)
      throw new RunnerCallError({
        code: "invalid",
        message: "A request ID is required.",
      });
    const key = createHash("sha256")
      .update(op + "\0" + input.requestId)
      .digest("hex");
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify(input, (_key, value) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(
                Object.entries(value).sort(([a], [b]) =>
                  a < b ? -1 : a > b ? 1 : 0
                )
              )
            : value
        )
      )
      .digest("hex");
    const prior = this.pending.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new RunnerCallError({
          code: "conflict",
          message: "The request ID was already used for a different request.",
        });
      return prior.promise as Promise<T>;
    }
    const promise = this.execute(key, fingerprint, run);
    this.pending.set(key, { fingerprint, promise });
    try {
      return await promise;
    } finally {
      this.pending.delete(key);
    }
  }
  private async execute<T>(
    key: string,
    fingerprint: string,
    run: () => Promise<T>
  ): Promise<T> {
    const file = join(this.directory, key + ".json");
    const initialLease = this.options.write?.();
    if (this.options.write && !initialLease)
      throw new RunnerCallError({
        code: "fenced",
        message: "Runner receipt writes are fenced.",
      });
    try {
      await this.initialize();
      await this.prune();

      let saved: Receipt | undefined;
      try {
        saved = JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw unknown();
      }
      if (saved) {
        if (saved.fingerprint !== fingerprint)
          throw new RunnerCallError({
            code: "conflict",
            message: "The request ID was already used for a different request.",
          });
        if (
          saved.finishedAt === undefined ||
          Date.now() - saved.finishedAt >=
            (this.options.retentionMs ?? 10 * 60_000)
        )
          throw unknown();
        if (
          !saved.result ||
          !saved.result.startsWith(saved.finishedAt + "-") ||
          !saved.result.endsWith("-" + key + ".json") ||
          !this.resultBytes(saved.result)
        )
          throw unknown();
        let result: Result;
        try {
          result = JSON.parse(
            await readFile(
              join(this.directory, "results", saved.result),
              "utf8"
            )
          );
        } catch {
          throw unknown();
        }
        if (result.error) throw new RunnerCallError(result.error);
        return result.value as T;
      }
      if (
        this.count >= (this.options.maxRequestIds ?? 100_000) ||
        this.retainedBytes + this.reservedBytes >=
          (this.options.maxRetainedBytes ?? 512 * 1024 * 1024)
      )
        throw new RunnerCallError({
          code: "busy",
          message:
            "Runner request-ID safety ceiling reached; existing IDs remain protected.",
        });
      this.count++;
      // Write the intent before a side effect: a replacement process must never infer that it did not run.
      await writeFile(file, JSON.stringify({ fingerprint }), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      await this.sync();
    } finally {
      initialLease?.();
    }
    const result: Result = {};
    try {
      result.value = await run();
    } catch (error) {
      result.error =
        error instanceof RunnerCallError
          ? {
              code: error.code,
              message: error.message,
              ...(error.details !== undefined && { details: error.details }),
            }
          : {
              code: "failed",
              message: error instanceof Error ? error.message : String(error),
            };
    }
    const body = JSON.stringify(result);
    const bytes = Buffer.byteLength(body);
    const finishedAt = Date.now();
    const receipt: Receipt = {
      fingerprint,
      finishedAt,
      result: finishedAt + "-" + bytes + "-" + key + ".json",
    };
    const temporary = file + "." + randomUUID();
    const completionLease = this.options.write?.();
    if (this.options.write && !completionLease) throw unknown();
    let reserved = false;
    try {
      if (
        this.retainedBytes + this.reservedBytes + bytes >
        (this.options.maxRetainedBytes ?? 512 * 1024 * 1024)
      )
        throw unknown();
      this.reservedBytes += bytes;
      reserved = true;
      await writeFile(join(this.directory, "results", receipt.result!), body, {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      await this.sync(join(this.directory, "results"));
      await writeFile(temporary, JSON.stringify(receipt), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      await rename(temporary, file);
      await this.sync();
      this.retainedBytes += bytes;
    } catch {
      if (reserved)
        await rm(join(this.directory, "results", receipt.result!), {
          force: true,
        }).catch(() => {});
      throw unknown();
    } finally {
      if (reserved) this.reservedBytes -= bytes;
      try {
        await rm(temporary, { force: true });
      } finally {
        completionLease?.();
      }
    }
    if (result.error) throw new RunnerCallError(result.error);
    return result.value as T;
  }
}

/** Both carriers install these wrappers; request IDs identify creation, never a second PTY or command. */
export function retainMutationHandlers(
  receipts: RetainedRequests,
  handlers: Handlers
): Handlers {
  const exec = handlers.calls["checkout.exec"];
  const terminal = handlers.opens?.["terminal.open"];
  return {
    ...handlers,
    calls: {
      ...handlers.calls,
      ...(exec && {
        "checkout.exec": async (input, context) => {
          const remembered = await receipts.result(
            "checkout.exec",
            input,
            async () => {
              context.signal?.throwIfAborted();
              const output = {
                stdout: new CommandOutput(input.maxOutput),
                stderr: new CommandOutput(input.maxOutput),
              };
              const result = await exec(input, {
                ...context,
                async sendOutput(name, source, signal) {
                  for await (const chunk of source) {
                    signal.throwIfAborted();
                    if (!output[name].write(Buffer.from(chunk)))
                      throw new RunnerCallError({
                        code: "too_large",
                        message: "Command output exceeds its byte limit",
                      });
                  }
                },
              });
              const stdout = output.stdout.finish(),
                stderr = output.stderr.finish();
              return {
                ...result,
                stdout: output.stdout.received ? stdout.text : result.stdout,
                stderr: output.stderr.received ? stderr.text : result.stderr,
                ...(input.maxOutput !== null && {
                  truncated: Boolean(
                    result.truncated || stdout.truncated || stderr.truncated
                  ),
                }),
              };
            }
          );
          if (context.sendOutput) {
            const signal = context.signal ?? new AbortController().signal;
            await Promise.all(
              (["stdout", "stderr"] as const).map((name) =>
                context.sendOutput!(
                  name,
                  Readable.from([Buffer.from(remembered[name])]),
                  signal
                )
              )
            );
            return { ...remembered, stdout: "", stderr: "" };
          }
          return remembered;
        },
      }),
    },
    opens: {
      ...handlers.opens,
      ...(terminal && {
        "terminal.open": async (input, context) => {
          let created: Awaited<ReturnType<typeof terminal>> | undefined;
          try {
            const info = await receipts.result(
              "terminal.open",
              input,
              async () => {
                context.signal?.throwIfAborted();
                created = await terminal(input, context);
                return created.info;
              }
            );
            // A replay acknowledges the original creation. Its connection/PTY may already have closed; it never creates a replacement.
            return {
              info,
              channel: created?.channel ?? new PassThrough().end(),
            };
          } catch (error) {
            created?.channel.destroy();
            throw error;
          }
        },
      }),
    },
  };
}
