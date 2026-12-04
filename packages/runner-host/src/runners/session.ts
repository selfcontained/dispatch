import {
  type CallResult,
  type OpenResult,
  operationOutcome,
  applied,
  mutationOutcome,
  mapOperationOutcome,
} from "@dispatch/runner-protocol/contract";
import { SESSION_EVENTS_VERSION } from "@dispatch/runner-protocol/contract";
import {
  RunnerCallError,
  sessionFromWire,
  type CallName,
  type CallOptions,
  type Req,
  type Res,
  type Runner,
  type RunnerDescription,
} from "@dispatch/runner-protocol/contract";
import {
  operationChannel,
  launchLocalSession,
  openLocalSession,
  readLocalSession,
  requestLocalSession,
  sessionHostStream,
  type LocalSessionRunner,
} from "./local.js";
import {
  RunnerAcknowledgementLost,
  RunnerHostGone,
  RunnerUnavailable,
  RunnerUpdateFenced,
  type RemoteRunnerService,
} from "./enrolled/service.js";

export type SessionLaunchObservation = Awaited<
  ReturnType<typeof launchLocalSession>
>;
type SessionOptions<K extends CallName> = CallOptions<K> & {
  /** Client bookkeeping; never sent in the runner operation. */
  observeLaunch?: (observation: SessionLaunchObservation) => void;
  /** Best-effort host-failure log presentation, identical for every transport. */
  hostLog?: boolean;
  /** The native updater's idle stop may wait for a restarting Local child. */
  wait?: boolean;
};
export type SessionRunner = Omit<Runner, "call"> & {
  call<K extends CallName>(
    op: K,
    input: Req<K>,
    options?: SessionOptions<K>
  ): Promise<CallResult<K>>;
  openStream: LocalSessionRunner["openStream"];
};
type SessionChild = LocalSessionRunner &
  Partial<Pick<Runner, "describe" | "connection">>;
export type RunnerSessionConnection = Omit<Runner, "call"> &
  Pick<LocalSessionRunner, "call" | "openStream">;
export type SessionTransport = SessionChild;
export type SessionRunners = {
  child?: () => SessionChild | undefined;
  remote?: Pick<RemoteRunnerService, "available" | "call" | "openStream"> &
    Partial<
      Pick<
        RemoteRunnerService,
        | "connectionEpoch"
        | "lastConnectionEpoch"
        | "onConnectionChange"
        | "runnerDescriptions"
      >
    >;
};

export function localSessionRunner(
  resolve: SessionRunners["child"],
  describe: () => RunnerDescription,
  launchWatch: { timeoutMs: number; pollMs: number }
): SessionRunner {
  const child = () => {
    const current = resolve?.();
    if (!current)
      throw new RunnerCallError({
        code: "unavailable",
        message: "The session runner is unavailable.",
      });
    return current;
  };
  const runner: SessionRunner = {
    describe,
    connection: {
      get state() {
        return (
          resolve?.()?.connection?.state ??
          (resolve?.() ? "ready" : "unavailable")
        );
      },
      get epoch() {
        return resolve?.()?.connection?.epoch ?? 0;
      },
      onChange(listener) {
        return resolve?.()?.connection?.onChange(listener) ?? (() => {});
      },
    },
    async call<K extends CallName>(
      op: K,
      input: Req<K>,
      options?: SessionOptions<K>
    ): Promise<CallResult<K>> {
      const current = child();
      if (op === "session.launch") {
        const outcome = await mutationOutcome(
          launchLocalSession(current, input as Req<"session.launch">, {
            ...launchWatch,
            signal: options?.signal,
          })
        );
        if (outcome.outcome === "unknown_outcome")
          return outcome as CallResult<K>;
        options?.observeLaunch?.(outcome.value);
        return { outcome: "confirmed", value: {} } as CallResult<K>;
      }
      if (op === "session.stop") {
        if (options?.wait)
          return requestLocalSession(
            current,
            "session.stop",
            input as Req<"session.stop">,
            { signal: options?.signal, wait: true }
          ) as Promise<CallResult<K>>;
        try {
          return (await current.call(
            "session.stop",
            input as Req<"session.stop">,
            {
              wait: false,
              timeoutMs: 30_000,
              ...(options?.signal && { signal: options.signal }),
            }
          )) as CallResult<K>;
        } catch (error) {
          if (error instanceof RunnerCallError && error.code === "timeout")
            throw new RunnerAcknowledgementLost(error.message);
          throw error;
        }
      }
      if (op === "session.discard")
        return requestLocalSession(
          current,
          "session.discard",
          input as Req<"session.discard">,
          { signal: options?.signal }
        ) as Promise<CallResult<K>>;
      if (
        op === "session.alive" ||
        op === "session.logs" ||
        op === "session.list" ||
        op === "session.sample"
      )
        return readLocalSession(current, op, input as never, {
          signal: options?.signal,
        }) as Promise<CallResult<K>>;
      return current.call(op, input, options);
    },
    openStream: (op, input, options) =>
      op === "session.attach"
        ? openLocalSession(child(), op, input, options)
        : child().openStream(op, input, options),
    async open(op, input, options) {
      const opened = await runner.openStream(op, input, options);
      return mapOperationOutcome(op, opened, ({ info, channel }) => ({
        info,
        channel: operationChannel(op, channel),
      }));
    },
  };
  return sessionTransport(runner);
}

function sessionTransport(runner: SessionRunner): SessionRunner {
  const call = runner.call.bind(runner);
  runner.call = async (op, input, options) => {
    try {
      const response = await call(op, input, options);
      if (op === "session.logs" && options?.hostLog) {
        const text = (response as Res<"session.logs">).text.trim();
        const lines = (input as Req<"session.logs">).lines;
        return {
          text: text ? `\n\nHost log (last ${lines} lines):\n${text}` : "",
        } as typeof response;
      }
      return response;
    } catch (error) {
      if (op === "session.logs" && options?.hostLog)
        return { text: "" } as CallResult<typeof op>;
      return sessionFailure(error);
    }
  };
  const openStream = runner.openStream.bind(runner);
  runner.openStream = async (op, input, options) => {
    try {
      return await openStream(op, input, options);
    } catch (error) {
      return sessionFailure(error);
    }
  };
  return runner;
}

/** Translate carrier refusals consistently for both placements. */
function sessionFailure(error: unknown): never {
  if (!(error instanceof RunnerCallError)) throw error;
  if (error.code === "host_gone") throw new RunnerHostGone(error.message);
  if (error.code === "unavailable") throw new RunnerUnavailable(error.message);
  if (error.code === "unknown_outcome")
    throw new RunnerAcknowledgementLost(error.message);
  if (error.code === "fenced") throw new RunnerUpdateFenced(error.message);
  throw error;
}

export function enrolledSessionRunner(
  service: SessionRunners["remote"],
  runnerId: string,
  describe: () => RunnerDescription
): SessionRunner {
  const remote = () => {
    if (!service)
      throw new RunnerUnavailable("The session runner is unavailable.");
    return service;
  };
  const runner: SessionRunner = {
    describe,
    connection: {
      get state() {
        return service?.available(runnerId) ? "ready" : "unavailable";
      },
      get epoch() {
        return (
          service?.connectionEpoch?.(runnerId) ??
          service?.lastConnectionEpoch?.(runnerId) ??
          0
        );
      },
      onChange(listener) {
        return (
          service?.onConnectionChange?.((id) => {
            if (id === runnerId) listener(this.state);
          }) ?? (() => {})
        );
      },
    },
    async call(op, input, options) {
      try {
        const wireOptions =
          options?.signal || options?.onEvent
            ? { signal: options.signal, onEvent: options.onEvent }
            : undefined;
        return wireOptions
          ? await remote().call(runnerId, op, input, wireOptions)
          : await remote().call(runnerId, op, input);
      } catch (error) {
        return sessionFailure(error);
      }
    },
    async openStream(op, input, options) {
      try {
        return options?.signal
          ? await remote().openStream(runnerId, op, input, options.signal)
          : await remote().openStream(runnerId, op, input);
      } catch (error) {
        return sessionFailure(error);
      }
    },
    async open(op, input, options) {
      const opened = await runner.openStream(op, input, options);
      return mapOperationOutcome(op, opened, ({ info, channel }) => ({
        info,
        channel: operationChannel(op, channel),
      }));
    },
  };
  return sessionTransport(runner);
}

/** Only framing compatibility remains here; runner selection is already complete. */
export async function sessionHostChannel(
  runner: SessionRunner,
  agentId: string
) {
  const description = runner.describe();
  if (
    runner.connection.state === "ready" &&
    !description.builtIn &&
    description.capabilities.sessionEvents?.version !== SESSION_EVENTS_VERSION
  )
    throw new RunnerCallError({
      code: "unsupported",
      message: "Update this runner to open its sessions.",
    });
  const { channel } = await runner.openStream("session.attach", {
    session: sessionFromWire(agentId),
  });
  return sessionHostStream(channel, agentId, 32 * 1024 * 1024);
}
