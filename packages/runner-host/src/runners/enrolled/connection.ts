import { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  endsUpdateAttempt,
  type UpdateStatusFrame,
} from "@dispatch/runner-protocol";
import {
  operations,
  clientMessage,
  RunnerCallError,
  type OpName,
  type Req,
  type RunnerContractMode,
} from "@dispatch/runner-protocol/contract";
import type { LocalSocketConnection } from "@dispatch/runner-client/transport/local-socket";

type Peer = {
  admission: RunnerAdmission;
  epoch: number;
  approved(): boolean;
  connection: LocalSocketConnection;
};

const UPDATE_OPERATIONS = new Set<string>([
  "runner.describe",
  "runner.health",
  "update.offer",
  "update.fence",
  "update.activate",
  "update.confirm",
  "update.cancel",
]);
/** Commands use the existing fence code; old upcall decoders accept unavailable. */
export class RunnerUpdateRequired extends RunnerCallError {
  constructor(upcall = false) {
    super({
      code: upcall ? "unavailable" : "fenced",
      message:
        "This runner must update before serving agents. Update it in Settings → Runners.",
      details: { reason: "runner_update_required" },
    });
  }
}
/** One negotiated capability controls commands, upcalls, and opened channels. */
export class RunnerAdmission {
  private fenceAttempt?: string;
  private retained = new Set<string>();
  constructor(readonly mode: RunnerContractMode) {}
  require(operation: string, input?: unknown): void {
    if (this.mode === "full" || UPDATE_OPERATIONS.has(operation)) return;
    const session =
      input && typeof input === "object" && "session" in input
        ? input.session
        : undefined;
    if (
      (operation === "session.attach" || operation === "session.alive") &&
      typeof session === "string" &&
      this.retained.has(session)
    )
      return;
    throw new RunnerUpdateRequired(operation.startsWith("upcall:"));
  }
  /** Called only after schema, placement and current-connection checks. */
  sending(operation: string, input: unknown): void {
    if (this.mode === "full") return;
    if (operation === "update.fence") {
      const fence = input as Req<"update.fence">;
      this.fenceAttempt = fence.retained ? fence.attempt : undefined;
      this.retained.clear();
    } else if (
      operation === "update.cancel" &&
      (input as Req<"update.cancel">).attempt === this.fenceAttempt
    ) {
      this.fenceAttempt = undefined;
      this.retained.clear();
    }
  }
  observe(status: UpdateStatusFrame): void {
    if (this.mode === "full" || status.attemptId !== this.fenceAttempt) return;
    if (status.fenceCleared || endsUpdateAttempt(status)) {
      this.retained.clear();
      this.fenceAttempt = undefined;
    } else if (status.reason === "fence_ready") {
      this.retained = new Set(status.retained?.map((host) => host.sessionId));
    }
  }
  channel(operation: string, input: unknown, channel: Duplex): Duplex {
    try {
      this.require(operation, input);
    } catch (error) {
      channel.destroy();
      throw error;
    }
    if (this.mode === "full") return channel;
    // The only admitted channel is retained-session proof. It stays read-only
    // even if the update is cancelled and its ordinary update hold is released.
    const decoder = new StringDecoder("utf8");
    let pending = "";
    const proof = new Duplex({
      allowHalfOpen: false,
      read() {
        channel.resume();
      },
      write(chunk: Buffer, _encoding, done) {
        try {
          pending += decoder.write(chunk);
          if (pending.length > 65536) throw new RunnerUpdateRequired();
          const frames: unknown[] = [];
          let end: number;
          while ((end = pending.indexOf("\n")) !== -1) {
            const line = pending.slice(0, end).trim();
            pending = pending.slice(end + 1);
            if (!line) continue;
            let frame: unknown;
            try {
              frame = JSON.parse(line);
            } catch {
              throw new RunnerUpdateRequired();
            }
            if (
              !clientMessage.check(frame) ||
              (frame.type !== "hello" && frame.type !== "ping")
            )
              throw new RunnerUpdateRequired();
            frames.push(frame);
          }
          if (!frames.length) return done();
          channel.write(
            frames.map((frame) => JSON.stringify(frame) + "\n").join(""),
            done
          );
        } catch (error) {
          done(error as Error);
        }
      },
      final(done) {
        if (pending.trim()) return done(new RunnerUpdateRequired());
        channel.end();
        done();
      },
      destroy(error, done) {
        channel.destroy();
        done(error);
      },
    });
    channel.on("data", (chunk) => {
      if (!proof.push(chunk)) channel.pause();
    });
    channel.once("end", () => proof.push(null));
    channel.once("close", () => proof.destroy());
    channel.once("error", (error) => proof.destroy(error));
    return proof;
  }
}
/** Convenience for conformance checks without retained-session state. */
export function requireRunnerOperation(
  mode: RunnerContractMode,
  operation: string
): void {
  new RunnerAdmission(mode).require(operation);
}

function sessionIds(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const ids = new Set<string>();
  const add = (target: unknown) => {
    if (
      target &&
      typeof target === "object" &&
      "session" in target &&
      typeof target.session === "string"
    )
      ids.add(target.session);
  };
  add(input);
  if ("target" in input) add(input.target);
  if ("source" in input) add(input.source);
  if ("sessions" in input && Array.isArray(input.sessions)) {
    for (const session of input.sessions)
      if (typeof session === "string") ids.add(session);
  }
  return [...ids];
}

/**
 * Pin the authenticated connection before looking up placements. Only the
 * current registration can write, including after a reconnect during lookup.
 * The caller writes synchronously inside send, with no asynchronous gap.
 */
export async function withSessionPeer<K extends OpName, T>(
  runnerId: string,
  op: K,
  input: Req<K>,
  current: () => Peer | undefined,
  ownsSessions: (runnerId: string, sessions: string[]) => Promise<boolean>,
  send: (connection: LocalSocketConnection, admission: RunnerAdmission) => T,
  expectedEpoch?: number
): Promise<Awaited<T>> {
  const peer = current();
  const unavailable = () =>
    new RunnerCallError({
      code: "unavailable",
      message: "The session runner is unavailable.",
    });
  if (
    !peer ||
    !peer.approved() ||
    !peer.connection.connected ||
    (expectedEpoch !== undefined && expectedEpoch !== peer.epoch)
  )
    throw unavailable();
  peer.admission.require(op, input);
  if (!operations[op].request.check(input))
    throw new RunnerCallError({
      code: "invalid",
      message: `Invalid ${op} request`,
    });
  const sessions = sessionIds(input);
  if (sessions.length && !(await ownsSessions(runnerId, sessions)))
    throw new RunnerCallError({
      code: "not_found",
      message: "The session is unavailable on this runner.",
    });
  if (peer !== current() || !peer.approved() || !peer.connection.connected)
    throw unavailable();
  peer.admission.require(op, input);
  peer.admission.sending(op, input);
  return await send(peer.connection, peer.admission);
}

export { operationChannel as openOperationChannel } from "@dispatch/runner-client/session";
export type OperationConnection = LocalSocketConnection;
