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
  /** Preserve this controller's existing host-failure log presentation. */
  hostLog?: boolean;
  /** The native updater's idle stop may wait for a restarting Local child. */
  wait?: boolean;
};
export type SessionRunner = Omit<Runner, "call"> & {
  call<K extends CallName>(
    op: K,
    input: Req<K>,
    options?: SessionOptions<K>
  ): Promise<Res<K>>;
  openStream: LocalSessionRunner["openStream"];
  /** Whether the transport service is configured (not whether its peer is online). */
  readonly enabled: boolean;
  clearControllerState(agentId: string): Promise<void>;
  beforeStop(callbacks: { detach(): void; shutdown(): void }): void;
  readonly queuesOperations: boolean;
  launchFailureIsHostFailure(error: unknown): boolean;
  readonly hostFrameLimit?: number;
};
type SessionChild = LocalSessionRunner &
  Partial<Pick<Runner, "describe" | "connection">>;
export type RunnerSessionConnection = Omit<Runner, "call"> &
  Pick<LocalSessionRunner, "call" | "openStream">;
export type SessionTransport = SessionChild;
export type SessionRunners = {
  clearControllerState?: (agentId: string) => Promise<void>;
  child?: () => SessionChild | undefined;
  remote?: Pick<RemoteRunnerService, "available" | "call" | "openStream"> &
    Partial<
      Pick<
        RemoteRunnerService,
        | "connectionEpoch"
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
    enabled: true,
    get queuesOperations() {
      return describe().capabilities.queuedOperations === true;
    },
    beforeStop({ detach, shutdown }) {
      detach();
      shutdown();
    },
    launchFailureIsHostFailure() {
      return true;
    },
    async clearControllerState() {
      /* This adapter owns its host state; retirement releases it. */
    },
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
    ): Promise<Res<K>> {
      const current = child();
      if (op === "session.launch") {
        const observation = await launchLocalSession(
          current,
          input as Req<"session.launch">,
          { ...launchWatch, signal: options?.signal }
        );
        options?.observeLaunch?.(observation);
        return {} as Res<K>;
      }
      if (op === "session.stop") {
        if (options?.wait)
          return requestLocalSession(
            current,
            "session.stop",
            input as Req<"session.stop">,
            { signal: options?.signal, wait: true }
          ) as Promise<Res<K>>;
        try {
          return (await current.call(
            "session.stop",
            input as Req<"session.stop">,
            {
              wait: false,
              timeoutMs: 30_000,
              ...(options?.signal && { signal: options.signal }),
            }
          )) as Res<K>;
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
        ) as Promise<Res<K>>;
      if (op === "session.logs" && options?.hostLog) {
        const text = await readLocalSession(
          current,
          "session.logs",
          input as Req<"session.logs">,
          { signal: options?.signal }
        )
          .then(({ text }) => text.trim())
          .catch(() => "");
        const lines = (input as Req<"session.logs">).lines;
        return {
          text: text ? `\n\nHost log (last ${lines} lines):\n${text}` : "",
        } as Res<K>;
      }
      if (
        op === "session.alive" ||
        op === "session.logs" ||
        op === "session.list" ||
        op === "session.sample"
      )
        return readLocalSession(current, op, input as never, {
          signal: options?.signal,
        }) as Promise<Res<K>>;
      return current.call(op, input, options);
    },
    openStream: (op, input, options) =>
      op === "session.attach"
        ? openLocalSession(child(), op, input, options)
        : child().openStream(op, input, options),
    async open(op, input, options) {
      const { info, channel } = await runner.openStream(op, input, options);
      return { info, channel: operationChannel(op, channel) };
    },
  };
  const call = runner.call.bind(runner);
  runner.call = async (op, input, options) => {
    try {
      return await call(op, input, options);
    } catch (error) {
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
  describe: () => RunnerDescription,
  clearControllerState: (agentId: string) => Promise<void> = async () => {}
): SessionRunner {
  const remote = () => {
    if (!service) throw new RunnerUnavailable("Remote runner is disabled.");
    return service;
  };
  const runner: SessionRunner = {
    describe,
    enabled: Boolean(service),
    get queuesOperations() {
      return describe().capabilities.queuedOperations === true;
    },
    beforeStop() {},
    launchFailureIsHostFailure(error) {
      return error instanceof RunnerHostGone;
    },
    clearControllerState,
    hostFrameLimit: 32 * 1024 * 1024,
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
      const { info, channel } = await runner.openStream(op, input, options);
      return { info, channel: operationChannel(op, channel) };
    },
  };
  return runner;
}

/** Only framing compatibility remains here; runner selection is already complete. */
export async function sessionHostChannel(
  runner: SessionRunner,
  agentId: string
) {
  const { channel } = await runner.openStream("session.attach", {
    session: sessionFromWire(agentId),
  });
  return sessionHostStream(channel, agentId, runner.hostFrameLimit);
}
