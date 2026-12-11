import { Readable, type Duplex, type Writable } from "node:stream";
import {
  agentMcpInput,
  MAX_UPCALL_BODY_BYTES,
  MAX_UPCALLS,
  RunnerCallError,
  upcallCancel,
  upcallError,
  upcallReply,
  upcallRequest,
  type AgentMcpInput,
  type AgentMcpHead,
  type UpcallHandler,
  type RunnerError,
} from "@dispatch/runner-protocol/contract";
import type { FlowStreams } from "../v1/streams.js";
import type { frameWriter } from "../v1/node.js";

type Send = ReturnType<typeof frameWriter<unknown>>;
const bodyId = (id: number) => `up:${id}:body`;
/** Delivery classification is separate from the peer's operation error code. */
export class UpcallFailure extends RunnerCallError {
  constructor(
    error: RunnerError,
    readonly delivery: "not_sent" | "outcome_unknown" | "failed"
  ) {
    super(error);
  }
}
const failure = (
  code: "unavailable" | "unknown_outcome" | "cancelled" | "too_large",
  message: string,
  delivery: UpcallFailure["delivery"] = code === "unknown_outcome"
    ? "outcome_unknown"
    : "not_sent"
) => new UpcallFailure({ code, message }, delivery);

/** One sender per authenticated connection. No request is retried here. */
export class UpcallSender {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve(head: AgentMcpHead): void; reject(error: Error): void }
  >();
  constructor(
    private socket: Duplex,
    private streams: FlowStreams,
    private send: Send,
    private ready: () => boolean
  ) {
    socket.once("close", () => {
      for (const call of this.pending.values())
        call.reject(
          failure(
            "unknown_outcome",
            "Connection closed after the upcall was sent; its outcome is unknown"
          )
        );
      this.pending.clear();
    });
  }
  /** The sink is registered before sending. `finished` includes the body acknowledgement. */
  request(
    input: AgentMcpInput,
    sink: Writable,
    signal?: AbortSignal
  ): Promise<{ head: AgentMcpHead; finished: Promise<void> }> {
    if (!this.ready() || this.socket.destroyed)
      return Promise.reject(
        failure("unavailable", "Upcall was not sent: connection is unavailable")
      );
    if (signal?.aborted)
      return Promise.reject(
        failure("cancelled", "Upcall was not sent: cancelled")
      );
    if (
      !agentMcpInput.check(input) ||
      Buffer.byteLength(input.body) > MAX_UPCALL_BODY_BYTES
    )
      return Promise.reject(
        failure("too_large", "Upcall request exceeds 1 MiB")
      );
    if (this.pending.size >= MAX_UPCALLS)
      return Promise.reject(
        failure("unavailable", "Upcall was not sent: too many requests")
      );
    const id = this.nextId++;
    const aborter = new AbortController();
    let sent = false;
    const finished = this.streams
      .receive(bodyId(id), sink, aborter.signal, {
        stall: "blocked",
        waitForOpenWithoutDeadline: true,
      })
      .catch((error) => {
        if (this.socket.destroyed)
          throw failure(
            "unknown_outcome",
            "Connection closed while receiving the upcall body"
          );
        if (error instanceof RunnerCallError)
          throw new UpcallFailure(
            { code: error.code, message: error.message },
            sent ? "outcome_unknown" : "not_sent"
          );
        throw new UpcallFailure(
          {
            code: "failed",
            message:
              error instanceof Error ? error.message : "Upcall body failed",
          },
          sent ? "outcome_unknown" : "not_sent"
        );
      });
    void finished.catch(() => {});
    const cleanup = () => {
      signal?.removeEventListener("abort", cancel);
      this.pending.delete(id);
    };
    const cancel = () => {
      try {
        this.send({ up: id, cancel: true });
      } catch {
        /* connection closed */
      }
      this.pending
        .get(id)
        ?.reject(
          failure(
            "cancelled",
            "Upcall cancelled",
            sent ? "outcome_unknown" : "not_sent"
          )
        );
      aborter.abort();
      cleanup();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    void finished.then(cleanup, (error) => {
      this.pending.get(id)?.reject(error);
      cleanup();
    });
    return new Promise<AgentMcpHead>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.send({ up: id, op: "agent.mcp", input });
        sent = true;
      } catch {
        aborter.abort();
        cleanup();
        reject(
          failure(
            "unavailable",
            "Upcall was not sent: connection is unavailable"
          )
        );
      }
    }).then(
      (head) => ({ head, finished }),
      (error) => {
        aborter.abort();
        cleanup();
        throw error;
      }
    );
  }
  handle(frame: unknown): boolean {
    if (!upcallReply.check(frame)) return false;
    const call = this.pending.get(frame.up);
    if (frame.ok) call?.resolve(frame.value);
    else call?.reject(new UpcallFailure(frame.error, "failed"));
    return true;
  }
}

/** The controller's receiver, used unchanged by both carriers. */
export class UpcallReceiver {
  private active = new Map<number, AbortController>();
  handler?: UpcallHandler;
  constructor(
    private socket: Duplex,
    private streams: FlowStreams,
    private send: Send
  ) {
    socket.once("close", () => {
      for (const call of this.active.values()) call.abort();
      this.active.clear();
    });
  }
  handle(frame: unknown): boolean {
    if (upcallCancel.check(frame)) {
      this.active.get(frame.up)?.abort();
      return true;
    }
    if (!upcallRequest.check(frame)) return false;
    if (this.active.has(frame.up) || frame.up < 1) {
      this.socket.destroy();
      return true;
    }
    const refuse = (code: "too_large" | "unavailable", message: string) =>
      this.send({ up: frame.up, ok: false, error: { code, message } });
    if (Buffer.byteLength(frame.input.body) > MAX_UPCALL_BODY_BYTES) {
      refuse("too_large", "Upcall request exceeds 1 MiB");
      return true;
    }
    if (!this.handler || this.active.size >= MAX_UPCALLS) {
      refuse("unavailable", "Upcall receiver is unavailable");
      return true;
    }
    const aborter = new AbortController();
    this.active.set(frame.up, aborter);
    let complete!: () => void;
    const responseFinished = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const close = () => complete();
    aborter.signal.addEventListener("abort", close, { once: true });
    void (async () => {
      let headSent = false;
      try {
        const response = await this.handler!(frame.input, {
          signal: aborter.signal,
          responseFinished,
        });
        if (aborter.signal.aborted) {
          await response.body?.cancel();
          return;
        }
        this.send({
          up: frame.up,
          ok: true,
          value: {
            status: response.status,
            contentType:
              response.headers.get("content-type") ?? "application/json",
          },
        });
        headSent = true;
        const source = response.body
          ? Readable.fromWeb(
              response.body as import("node:stream/web").ReadableStream
            )
          : Readable.from([]);
        await this.streams.send(bodyId(frame.up), source, aborter.signal, {
          stall: "blocked",
        });
      } catch (error) {
        if (!this.socket.destroyed && !aborter.signal.aborted) {
          // A partially delivered body fails its stream; never send a second head.
          this.streams.interrupt(bodyId(frame.up), "cancelled");
          try {
            if (!headSent)
              this.send({
                up: frame.up,
                ok: false,
                error: {
                  code:
                    error instanceof RunnerCallError &&
                    upcallError.check({
                      code: error.code,
                      message: error.message,
                    })
                      ? error.code
                      : "unavailable",
                  message:
                    error instanceof Error ? error.message : "Upcall failed",
                  ...(error instanceof RunnerCallError &&
                    error.details !== undefined && { details: error.details }),
                },
              });
          } catch {
            /* closed */
          }
        }
      } finally {
        complete();
        aborter.signal.removeEventListener("abort", close);
        this.active.delete(frame.up);
      }
    })();
    return true;
  }
}
