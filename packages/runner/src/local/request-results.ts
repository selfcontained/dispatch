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
import { PassThrough, Readable, type Duplex } from "node:stream";
import {
  RunnerCallError,
  operations,
  type OperationSpec,
  type RunnerError,
} from "@dispatch/runner-protocol/contract";
import { CommandOutput } from "@dispatch/runner-client/transport/local-socket";
import { isSessionFileData } from "@dispatch/runner-protocol";
import { pipeline } from "node:stream/promises";
import type { Handlers, ConnectionContext } from "../handlers.js";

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
    { fingerprint: string; promise: Promise<unknown>; prepared: Promise<void> }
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
      write?: (op: string) => (() => void) | null;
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
  async result<T, I extends object>(
    op: string,
    input: I,
    run: () => Promise<T>,
    onPrepared?: () => void
  ): Promise<T> {
    const spec = (operations as Record<string, OperationSpec>)[op];
    if (spec?.retry.kind !== "key")
      throw new Error(`Operation ${op} does not declare a retry key`);
    const request = input as Record<string, unknown>;
    if (spec.retry.key.includes("requestId") && !request.requestId)
      throw new RunnerCallError({
        code: "invalid",
        message: "A request ID is required.",
      });
    const canonical = (value: unknown) =>
      JSON.stringify(value, (_key, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
              Object.entries(value).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0
              )
            )
          : value
      );
    // Retry keys are scoped to the operation and, for session operations, its session.
    const key = createHash("sha256")
      .update(
        // Request IDs are globally unique within their operation. Preserve their
        // original receipt identity across upgrades from the exec/terminal cache.
        spec.retry.key.length === 1 && spec.retry.key[0] === "requestId"
          ? op + "\0" + request.requestId
          : canonical([
              op,
              spec.scope === "session" ? request.session : null,
              spec.retry.key.map((field) => request[field] ?? null),
            ])
      )
      .digest("hex");
    // A blob is a connection-local transfer handle. Its content is identified by digest/size.
    const fingerprint = createHash("sha256")
      .update(
        canonical(
          op === "files.put" ? { ...request, blob: undefined } : request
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
      await prior.prepared;
      onPrepared?.();
      return prior.promise as Promise<T>;
    }
    const prepared = Promise.withResolvers<void>();
    const promise = this.execute(op, key, fingerprint, async () => {
      prepared.resolve();
      return run();
    }).finally(prepared.resolve);
    // The result can fail before a queued caller resumes from preparation.
    void promise.catch(() => {});
    this.pending.set(key, { fingerprint, promise, prepared: prepared.promise });
    try {
      await prepared.promise;
      onPrepared?.();
      return await promise;
    } finally {
      this.pending.delete(key);
    }
  }
  private async execute<T>(
    op: string,
    key: string,
    fingerprint: string,
    run: () => Promise<T>
  ): Promise<T> {
    const file = join(this.directory, key + ".json");
    // Protected updater metadata remains writable across its own fence transition,
    // just like its existing durable attempt/fence records. Workload writes still need leases.
    const protectedUpdate =
      (operations as Record<string, OperationSpec>)[op].capability ===
      "selfUpdate";
    const initialLease = protectedUpdate ? () => {} : this.options.write?.(op);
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
            "Runner retained-result capacity reached; existing IDs remain protected.",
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
    const completionLease = protectedUpdate
      ? () => {}
      : this.options.write?.(op);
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

/** Resource adapters surround the one table-driven cache; they do not decide which mutations are keyed. */
export function retainMutationHandlers(
  receipts: RetainedRequests,
  handlers: Handlers
): Handlers {
  type Call = (
    input: Record<string, unknown>,
    context: ConnectionContext
  ) => Promise<unknown>;
  type Open = (
    input: Record<string, unknown>,
    context: ConnectionContext
  ) => Promise<{ info: unknown; channel: Duplex }>;
  const calls = { ...handlers.calls } as Record<string, Call>;
  const opens = { ...handlers.opens } as Record<string, Open>;
  for (const [op, handler] of Object.entries(calls)) {
    const spec = (operations as Record<string, OperationSpec>)[op];
    if (spec?.retry.kind !== "key") continue;
    calls[op] = async (input, context) => {
      let runContext = context;
      let finishTransfer: (() => Promise<void>) | undefined;
      if (op === "files.put" && !isSessionFileData(input.blob)) {
        // Register before the first await: local frames can immediately follow the request.
        if (context.receiveBlobPath) {
          const taken = context.receiveBlobPath(String(input.blob));
          void taken.catch(() => {});
          runContext = { ...context, receiveBlobPath: () => taken };
          finishTransfer = async () => {
            await taken;
          };
        } else {
          const body = new PassThrough();
          const received = context.receiveBlob(String(input.blob), body);
          void received.catch(() => {});
          let consumed = false;
          runContext = {
            ...context,
            receiveBlob: async (_id, sink) => {
              consumed = true;
              await Promise.all([received, pipeline(body, sink)]);
            },
          };
          finishTransfer = async () => {
            // A receipt replay still drains this connection's redundant upload.
            if (!consumed) body.resume();
            await received;
          };
        }
      }
      try {
        const remembered = await receipts.result(
          op,
          input,
          async () => {
            context.signal?.throwIfAborted();
            if (op !== "checkout.exec") return handler(input, runContext);
            const requested = input.maxOutput as number | null;
            const limit =
              requested === null ? null : Math.min(requested, 32 * 1024 * 1024);
            const output = {
              stdout: new CommandOutput(limit),
              stderr: new CommandOutput(limit),
            };
            const result = (await handler(input, {
              ...runContext,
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
            })) as {
              stdout: string;
              stderr: string;
              exitCode: number;
              truncated?: boolean;
            };
            // Inline and streamed results obey the same collection ceiling before disk retention.
            for (const name of ["stdout", "stderr"] as const)
              if (
                !output[name].received &&
                !output[name].write(Buffer.from(result[name]))
              )
                throw new RunnerCallError({
                  code: "too_large",
                  message: "Command output exceeds its byte limit",
                });
            const stdout = output.stdout.finish(),
              stderr = output.stderr.finish();
            return {
              ...result,
              stdout: output.stdout.received ? stdout.text : result.stdout,
              stderr: output.stderr.received ? stderr.text : result.stderr,
              ...(limit !== null && {
                truncated: Boolean(
                  result.truncated || stdout.truncated || stderr.truncated
                ),
              }),
            };
          },
          context.mutationPrepared
        );
        if (op === "checkout.exec" && context.sendOutput) {
          const result = remembered as { stdout: string; stderr: string };
          const signal = context.signal ?? new AbortController().signal;
          await Promise.all(
            (["stdout", "stderr"] as const).map((name) =>
              context.sendOutput!(
                name,
                Readable.from([Buffer.from(result[name])]),
                signal
              )
            )
          );
          return { ...result, stdout: "", stderr: "" };
        }
        await finishTransfer?.();
        return remembered;
      } catch (error) {
        await finishTransfer?.().catch(() => {});
        throw error;
      }
    };
  }
  for (const [op, handler] of Object.entries(opens)) {
    const spec = (operations as Record<string, OperationSpec>)[op];
    if (spec?.retry.kind !== "key") continue;
    opens[op] = async (input, context) => {
      let created: Awaited<ReturnType<Open>> | undefined;
      try {
        const info = await receipts.result(
          op,
          input,
          async () => {
            context.signal?.throwIfAborted();
            created = await handler(input, context);
            return created.info;
          },
          context.mutationPrepared
        );
        // A replay acknowledges creation; the original resource may have closed.
        return { info, channel: created?.channel ?? new PassThrough().end() };
      } catch (error) {
        created?.channel.destroy();
        throw error;
      }
    };
  }
  return {
    ...handlers,
    calls: calls as Handlers["calls"],
    opens: opens as Handlers["opens"],
  };
}
