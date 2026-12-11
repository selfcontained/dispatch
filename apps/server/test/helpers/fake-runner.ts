import { Duplex, PassThrough } from "node:stream";
import {
  operationOutcome,
  mapOperationOutcome,
  type OpenResult,
  runnerIdFromWire,
  RunnerCallError,
  type CallName,
  type CallResult,
  type CallOptions,
  type HandlerContext,
  type ConnectionState,
  type OpenName,
  type Req,
  type Res,
  type Runner,
  type RunnerHandlers,
} from "@dispatch/runner-protocol/contract";
import { RUNNER_WIRE_VERSION } from "@dispatch/runner-protocol";

/** No fallback to native execution: every operation must be explicitly scripted. */
export function fakeRunner(options: { now?: () => number } = {}) {
  const handlers: Partial<RunnerHandlers> = {};
  const calls: Array<{ op: string; input: unknown; at: number }> = [];
  const listeners = new Set<(state: ConnectionState) => void>();
  let state: ConnectionState = "ready";
  let epoch = 1;
  let generation = 0;
  const streams = new Set<Duplex>();
  const streamHandlers = new Map<
    OpenName,
    (
      input: never
    ) =>
      | { info: unknown; channel: Duplex }
      | Promise<{ info: unknown; channel: Duplex }>
  >();
  const record = (op: string, input: unknown) => {
    calls.push({ op, input, at: (options.now ?? Date.now)() });
    if (state !== "ready")
      throw new RunnerCallError({
        code: "unavailable",
        message: "Scripted outage",
      });
  };
  const openStream = async <K extends OpenName>(op: K, input: Req<K>) => {
    record(op, input);
    const openingGeneration = generation;
    const handler = streamHandlers.get(op) as
      | ((
          input: Req<K>
        ) =>
          | { info: Res<K>; channel: Duplex }
          | Promise<{ info: Res<K>; channel: Duplex }>)
      | undefined;
    if (!handler) throw new Error(`Unscripted stream ${op}`);
    const opening = handler(input);
    const { info, channel } = "then" in opening ? await opening : opening;
    if (openingGeneration !== generation) {
      channel.destroy();
      throw new RunnerCallError({
        code: "unavailable",
        message: "Scripted carrier opened after its connection was invalidated",
      });
    }
    streams.add(channel);
    channel.once("close", () => streams.delete(channel));
    return operationOutcome(op, async () => ({ info, channel })) as Promise<
      OpenResult<K, Duplex>
    >;
  };
  const runner: Runner = {
    describe: () => ({
      runnerId: runnerIdFromWire("local"),
      displayName: "Fake runner",
      build: { version: "fixture" },
      protocol: RUNNER_WIRE_VERSION,
      engines: [],
      capabilities: { sessionEvents: { version: 1, adapters: {} } },
    }),
    connection: {
      get state() {
        return state;
      },
      get epoch() {
        return epoch;
      },
      onChange(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    async call<K extends CallName>(
      op: K,
      input: Req<K>,
      opts?: CallOptions<K>
    ) {
      record(op, input);
      const handler = handlers[op] as
        | ((req: Req<K>, ctx: HandlerContext<K>) => Promise<Res<K>>)
        | undefined;
      if (!handler) throw new Error(`Unscripted call ${op}`);
      return operationOutcome(op, () =>
        handler(input, {
          signal: opts?.signal ?? new AbortController().signal,
          emit: (event) => opts?.onEvent?.(event),
        })
      ) as Promise<CallResult<K>>;
    },
    async open(op, input) {
      const result = await openStream(op, input);
      return mapOperationOutcome(op, result, ({ info, channel }) => ({
        info,
        channel: {
          write: (value: unknown) =>
            channel.write(JSON.stringify(value) + "\n"),
          onData(listener: (value: never) => void) {
            let buffer = "";
            const data = (chunk: Buffer) => {
              buffer += chunk.toString();
              let end: number;
              while ((end = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                if (line) listener(JSON.parse(line) as never);
              }
            };
            channel.on("data", data);
            return () => {
              channel.off("data", data);
            };
          },
          onClose(listener: () => void) {
            channel.on("close", listener);
            return () => {
              channel.off("close", listener);
            };
          },
          close: () => {
            channel.destroy();
          },
        },
      }));
    },
  };
  return {
    runner,
    session: { ...runner, openStream },
    calls,
    configure(script: Partial<RunnerHandlers>) {
      Object.assign(handlers, script);
    },
    on<K extends CallName>(op: K, handler: RunnerHandlers[K]) {
      Object.assign(handlers, { [op]: handler });
    },
    stream<K extends OpenName>(
      op: K,
      handler: (
        input: Req<K>
      ) =>
        | { info: Res<K>; channel: Duplex }
        | Promise<{ info: Res<K>; channel: Duplex }>
    ) {
      streamHandlers.set(op, handler);
    },
    state(next: ConnectionState) {
      state = next;
      if (next === "ready") epoch++;
      else generation++;
      for (const listener of listeners) listener(next);
      if (next !== "ready") for (const stream of streams) stream.destroy();
    },
    close() {
      generation++;
      for (const stream of streams) stream.destroy();
    },
  };
}

/** Both ends are memory streams; closing a carrier leaves fixture host state intact. */
export function memoryChannel() {
  const incoming = new PassThrough();
  const outgoing = new PassThrough();
  // Duplex.from destroys both halves with AbortError when a carrier closes.
  incoming.on("error", () => {});
  outgoing.on("error", () => {});
  const client = Duplex.from({ readable: incoming, writable: outgoing });
  client.on("error", () => {});
  return {
    client,
    incoming,
    outgoing,
  };
}
