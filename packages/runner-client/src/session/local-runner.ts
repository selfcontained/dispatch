import {
  type UpcallHandler,
  type CallResult,
  type OpenResult,
  mapOperationOutcome,
  operations,
  retainsRequestId,
  RunnerCallError,
  type CallName,
  type CallOptions,
  type CallerChannel,
  type Connection,
  type ConnectionState,
  type OpenName,
  type OperationSpec,
  type Req,
  type Res,
  type Runner,
  type RunnerDescription,
  type RunnerError,
  type Schema,
} from "@dispatch/runner-protocol/contract";
import { randomUUID } from "node:crypto";
/*
 * The caller's side of a local runner: one connection at a time to the
 * endpoint its supervisor reports, and the reconnect rules.
 *
 * - Unavailable is not dead. Calls and opens fail fast while the runner is
 *   down. Startup and supervision may explicitly wait for it with `wait: true`
 *   and a bounded AbortSignal; application operations never wait by default.
 * - A never-sent call and a lost repeat-safe reply both report `unavailable`.
 *   This means retry is safe, not that nothing ran. Other lost replies report
 *   `unknown_outcome`. With `wait: true`, only the contract's repeat-safe,
 *   keyed or state-guarded operations may repeat; default calls fail fast.
 * - The endpoint is never probed: the session dials only when it has calls
 *   to make or channels to open, or to come back after a loss, and holds at
 *   most one connection.
 */
import type { Duplex } from "node:stream";
import {
  connectLocalPort,
  type PortConnectRequest,
  type PortConnection,
} from "../transport/port-connect.js";

import {
  jsonLines,
  LocalSocketConnection,
  type LocalEndpoint,
} from "../transport/local-socket.js";

export type SessionCallOptions<K extends CallName | OpenName> =
  CallOptions<K> & {
    /**
     * Explicitly wait while the runner is unavailable. Defaults to false;
     * startup/supervision callers supply a bounded AbortSignal when opting in.
     */
    wait?: boolean;
    /**
     * The reply deadline of each attempt; null waits without one. Default:
     * the operation's deadline class.
     */
    timeoutMs?: number | null;
  };

export type LocalRunnerSessionOptions = {
  onUpcall?: UpcallHandler;
  /** Last known description, served until the runner first answers. */
  description: RunnerDescription;
  /** Backoff between dials while an endpoint is known but refuses. */
  retry?: { initialMs: number; maxMs: number };
  connectTimeoutMs?: number;
};

const unavailable = (message = "The session runner is unavailable.") =>
  new RunnerCallError({ code: "unavailable", message });

const sameEndpoint = (a: LocalEndpoint | null, b: LocalEndpoint | null) =>
  a === b || (!!a && !!b && a.socket === b.socket && a.nonce === b.nonce);

export class LocalRunnerSession implements Runner {
  private endpoint: LocalEndpoint | null = null;
  private current: LocalSocketConnection | null = null;
  private dialing = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private waiters = new Set<{
    resolve(connection: LocalSocketConnection): void;
    reject(error: RunnerCallError): void;
  }>();
  private state: ConnectionState = "connecting";
  private epoch = 0;
  private readonly listeners = new Set<(state: ConnectionState) => void>();
  private description: RunnerDescription;

  constructor(private readonly options: LocalRunnerSessionOptions) {
    this.description = options.description;
  }

  readonly connection: Connection = ((session) => ({
    get state() {
      return session.state;
    },
    get epoch() {
      return session.epoch;
    },
    onChange: (listener: (state: ConnectionState) => void) => {
      session.listeners.add(listener);
      return () => session.listeners.delete(listener);
    },
  }))(this);

  describe(): RunnerDescription {
    return this.description;
  }

  /**
   * The supervisor's current endpoint, or null while the runner is down. A
   * new endpoint replaces the connection to the old one.
   */
  setEndpoint(endpoint: LocalEndpoint | null): void {
    if (this.closed || sameEndpoint(this.endpoint, endpoint)) return;
    this.endpoint = endpoint;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.failures = 0;
    const previous = this.current;
    this.current = null;
    previous?.close();
    if (!endpoint) return this.setState("unavailable");
    if (this.waiters.size) this.dial();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.current?.close();
    this.current = null;
    for (const waiter of this.waiters)
      waiter.reject(unavailable("The session runner is unavailable."));
    this.waiters.clear();
    this.setState("closed");
  }

  private setState(state: ConnectionState) {
    if (this.state === state) return;
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  private dial() {
    if (this.dialing || this.current || this.closed || !this.endpoint) return;
    const endpoint = this.endpoint;
    this.dialing = true;
    if (this.state !== "unavailable") this.setState("connecting");
    LocalSocketConnection.connect(endpoint, this.options.connectTimeoutMs).then(
      (connection) => {
        this.dialing = false;
        if (this.closed || this.endpoint !== endpoint) {
          connection.close();
          return this.dial();
        }
        this.failures = 0;
        this.current = connection;
        if (this.options.onUpcall) connection.onUpcall(this.options.onUpcall);
        this.epoch += 1;
        connection.onClose(() => this.lost(connection));
        this.setState("ready");
        for (const waiter of this.waiters) waiter.resolve(connection);
        this.waiters.clear();
        void connection
          .call("runner.describe", {})
          .then((description) => {
            this.description = description;
          })
          .catch(() => {});
      },
      () => {
        this.dialing = false;
        if (this.closed) return;
        this.setState("unavailable");
        this.retryLater();
      }
    );
  }

  private lost(connection: LocalSocketConnection) {
    if (this.current !== connection) return;
    this.current = null;
    if (this.closed) return;
    this.setState("unavailable");
    // Come back for whoever is waiting; an idle session dials on demand.
    if (this.waiters.size) this.retryLater();
  }

  private retryLater() {
    if (this.timer || !this.endpoint) return;
    const { initialMs, maxMs } = this.options.retry ?? {
      initialMs: 100,
      maxMs: 2_000,
    };
    const delay = Math.min(maxMs, initialMs * 2 ** Math.min(this.failures, 10));
    this.failures += 1;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.dial();
    }, delay);
    this.timer.unref?.();
  }

  /** The live connection, waiting for one when asked to. */
  private async connected(
    wait: boolean,
    signal?: AbortSignal
  ): Promise<LocalSocketConnection> {
    if (this.closed) throw unavailable("The session runner is unavailable.");
    if (this.current?.connected) return this.current;
    if (!wait) {
      this.dial();
      throw unavailable();
    }
    if (signal?.aborted)
      throw new RunnerCallError({ code: "cancelled", message: "Cancelled" });
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.waiters.delete(waiter);
        reject(
          new RunnerCallError({ code: "cancelled", message: "Cancelled" })
        );
      };
      const waiter = {
        resolve: (connection: LocalSocketConnection) => {
          signal?.removeEventListener("abort", abort);
          resolve(connection);
        },
        reject: (error: RunnerCallError) => {
          signal?.removeEventListener("abort", abort);
          reject(error);
        },
      };
      this.waiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
      this.dial();
      // A lost connection with no timer pending (it was idle) needs a dial.
      if (!this.dialing && !this.current) this.retryLater();
    });
  }

  async call<K extends CallName>(
    op: K,
    req: Req<K>,
    opts: SessionCallOptions<K> = {}
  ): Promise<CallResult<K>> {
    const spec = operations[op] as OperationSpec;
    if (retainsRequestId(spec))
      req = {
        ...req,
        requestId: (req as { requestId?: string }).requestId ?? randomUUID(),
      } as Req<K>;
    const repeatable = spec.retry.kind !== "none";
    for (;;) {
      const connection = await this.connected(opts.wait === true, opts.signal);
      try {
        const result = await connection.call(op, req, {
          signal: opts.signal,
          timeoutMs: opts.timeoutMs,
          onEvent: opts.onEvent as ((event: unknown) => void) | undefined,
        });
        if (spec.retry.kind !== "repeat-safe") {
          const outcome =
            result as import("@dispatch/runner-protocol/contract").MutationOutcome<
              Res<K>
            >;
          if (
            outcome.outcome === "unknown_outcome" &&
            repeatable &&
            !connection.connected &&
            opts.wait === true &&
            !opts.signal?.aborted
          )
            throw outcome.error;
        }
        return result;
      } catch (error) {
        if (!(error instanceof RunnerCallError)) throw error;
        const again =
          error.code === "unavailable" ||
          (error.code === "unknown_outcome" &&
            repeatable &&
            !connection.connected);
        if (!again || opts.wait !== true || opts.signal?.aborted) throw error;
      }
    }
  }

  /** Open a channel as bytes: the transport's duplex. */
  async openStream<K extends OpenName>(
    op: K,
    req: Req<K>,
    opts: SessionCallOptions<K> = {}
  ): Promise<OpenResult<K, Duplex>> {
    const connection = await this.connected(opts.wait === true, opts.signal);
    return connection.openChannel(op, req, { signal: opts.signal });
  }

  async open<K extends OpenName>(
    op: K,
    req: Req<K>,
    opts: SessionCallOptions<K> = {}
  ): Promise<OpenResult<K>> {
    const result = await this.openStream(op, req, opts);
    return mapOperationOutcome(op, result, ({ info, channel }) => ({
      info,
      channel: operationChannel(op, channel),
    }));
  }

  /**
   * A byte stream to a loopback listener of one session's processes: the
   * grant on the live connection, the data on a second connection to the
   * same endpoint. Never waits for an unavailable runner.
   */
  async connectPort(
    request: PortConnectRequest,
    signal?: AbortSignal
  ): Promise<PortConnection> {
    const connection = await this.connected(false, signal);
    const endpoint = this.endpoint;
    if (!endpoint) throw unavailable();
    return connectLocalPort(endpoint, connection, request, signal);
  }

  /** Uncapped Local download, read once on the live connection. */
  async getFile(
    input: Req<"files.get">,
    signal?: AbortSignal
  ): Promise<Buffer> {
    const connection = await this.connected(false, signal);
    return connection.collectFile(input, { maxBytes: null, signal });
  }

  /** Hand the runner a blob it expects; on this transport a path may be sent. */
  async sendBlob(
    id: string,
    source: Parameters<LocalSocketConnection["sendBlob"]>[1],
    signal?: AbortSignal
  ): Promise<void> {
    const connection = await this.connected(false, signal);
    return connection.sendBlob(id, source, signal);
  }
}

export function operationChannel<K extends OpenName>(
  op: K,
  channel: Duplex
): CallerChannel<K> {
  const spec = (operations[op] as OperationSpec).channel;
  return typedChannel(
    channel,
    spec?.fromRunner === "bytes" ? null : (spec?.fromRunner ?? null),
    spec?.toRunner === "bytes" ? null : (spec?.toRunner ?? null)
  ) as unknown as CallerChannel<K>;
}

/** A channel over a duplex: JSON lines when typed, bytes otherwise. */
function typedChannel(
  duplex: Duplex,
  incoming: Schema<unknown> | null,
  outgoing: Schema<unknown> | null
) {
  const dataListeners = new Set<(data: unknown) => void>();
  const closeListeners = new Set<(error?: RunnerError) => void>();
  let failure: RunnerError | undefined;
  let closed = duplex.destroyed;
  const fail = (error: RunnerError) => {
    failure ??= error;
    duplex.destroy();
  };
  if (incoming)
    jsonLines(duplex, (message) => {
      if (!incoming.check(message))
        return fail({ code: "invalid", message: "Invalid channel message" });
      for (const listener of dataListeners) listener(message);
    });
  else
    duplex.on("data", (chunk: Buffer) => {
      for (const listener of dataListeners) listener(new Uint8Array(chunk));
    });
  duplex.on("error", () => {});
  duplex.once("close", () => {
    closed = true;
    for (const listener of closeListeners) listener(failure);
  });
  return {
    write(data: unknown) {
      if (outgoing && !outgoing.check(data))
        throw new RunnerCallError({
          code: "invalid",
          message: "Invalid channel message",
        });
      duplex.write(
        outgoing ? JSON.stringify(data) + "\n" : (data as Uint8Array)
      );
    },
    onData(listener: (data: unknown) => void) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onClose(listener: (error?: RunnerError) => void) {
      if (closed || duplex.destroyed) {
        let listening = true;
        queueMicrotask(() => {
          if (listening) listener(failure);
        });
        return () => {
          listening = false;
        };
      }
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      duplex.destroy();
    },
  };
}
