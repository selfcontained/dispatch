/*
 * Port grants this controller asked an enrolled runner for, waiting for the
 * runner's outbound data carrier. A token is bound to the exact peer that
 * received `port.connect` (registration, certificate fingerprint and live
 * connection epoch) and to the destination and session it named. The
 * carrier that presents it is consumed atomically after its signature was
 * verified; any mismatch ends the grant. Replacing, revoking, fencing or
 * closing the peer ends every pending and established stream it carries.
 */
import type { Duplex } from "node:stream";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import {
  PORT_GRANT_MS,
  PORT_HANDSHAKE_MS,
} from "@dispatch/runner-client/transport/port-stream";
import type { PortTunnelHello } from "@dispatch/runner-client/transport/port-tunnel";

export type PortTokenBinding = {
  runnerId: string;
  registrationId: string;
  fingerprint: string;
  epoch: number;
  /** The peer object that received the grant. */
  peer: object;
  target: string;
  session: string;
};

type Entry = PortTokenBinding & {
  token: string;
  resolve(io: Duplex): void;
  reject(error: Error): void;
  /** The claimed carrier, once the runner's outbound stream arrived. */
  arrived?: Duplex;
  /** `wait` handed the carrier to its caller, who owns it from then on. */
  consumed: boolean;
  cancel(): void;
};

const invalidated = () =>
  new RunnerCallError({
    code: "unavailable",
    message: "The runner connection changed before the port stream opened.",
  });

export class PortTokenStore {
  private readonly pending = new Map<string, Entry>();
  private readonly active = new Map<string, Set<Duplex>>();

  get pendingCount() {
    return this.pending.size;
  }

  activeCount(runnerId?: string) {
    if (runnerId) return this.active.get(runnerId)?.size ?? 0;
    let total = 0;
    for (const streams of this.active.values()) total += streams.size;
    return total;
  }

  /**
   * Register before `port.connect` is sent: the carrier may arrive before
   * the acknowledgement. `wait` resolves with the claimed carrier.
   */
  expect(token: string, binding: PortTokenBinding) {
    let settle!: { resolve(io: Duplex): void; reject(error: Error): void };
    const arrived = new Promise<Duplex>((resolve, reject) => {
      settle = { resolve, reject };
    });
    arrived.catch(() => {});
    const timer = setTimeout(
      () =>
        this.end(
          token,
          new RunnerCallError({
            code: "timeout",
            message: "The runner's port carrier did not arrive.",
          })
        ),
      PORT_GRANT_MS + PORT_HANDSHAKE_MS
    );
    timer.unref?.();
    const entry: Entry = {
      ...binding,
      token,
      resolve: settle.resolve,
      reject: settle.reject,
      consumed: false,
      cancel: () => clearTimeout(timer),
    };
    this.pending.set(token, entry);
    return {
      wait: (signal: AbortSignal) => {
        const abort = () =>
          this.end(
            token,
            new RunnerCallError({ code: "cancelled", message: "Cancelled" })
          );
        if (signal.aborted) abort();
        signal.addEventListener("abort", abort, { once: true });
        return arrived
          .then((io) => {
            entry.consumed = true;
            return io;
          })
          .finally(() => signal.removeEventListener("abort", abort));
      },
      drop: () => {
        this.end(token, invalidated());
        // Claimed (the runner dialed out) but nobody took it: the grant
        // failed or was aborted. Close it so the runner frees its target.
        if (entry.arrived && !entry.consumed) entry.arrived.destroy();
      },
    };
  }

  /**
   * Consume the token for a verified hello. `current` re-checks that the
   * bound peer is still the live, approved connection.
   */
  claim(
    hello: PortTunnelHello,
    current: (binding: PortTokenBinding) => boolean
  ): ((io: Duplex) => void) | undefined {
    const entry = this.pending.get(hello.token);
    if (!entry) return undefined;
    this.pending.delete(hello.token);
    entry.cancel();
    if (
      entry.registrationId !== hello.registration ||
      entry.fingerprint !== hello.fingerprint ||
      !current(entry)
    ) {
      entry.reject(invalidated());
      return undefined;
    }
    return (io) => {
      entry.arrived = io;
      this.track(entry.runnerId, io);
      entry.resolve(io);
    };
  }

  private track(runnerId: string, io: Duplex) {
    const streams = this.active.get(runnerId) ?? new Set<Duplex>();
    streams.add(io);
    this.active.set(runnerId, streams);
    io.once("close", () => {
      streams.delete(io);
      if (!streams.size && this.active.get(runnerId) === streams)
        this.active.delete(runnerId);
    });
  }

  private end(token: string, error: Error) {
    const entry = this.pending.get(token);
    if (!entry) return;
    this.pending.delete(token);
    entry.cancel();
    entry.reject(error);
  }

  /** End every pending and established stream of a runner, or of all. */
  invalidate(runnerId?: string) {
    for (const entry of [...this.pending.values()])
      if (!runnerId || entry.runnerId === runnerId)
        this.end(entry.token, invalidated());
    for (const [id, streams] of [...this.active])
      if (!runnerId || id === runnerId)
        for (const io of [...streams]) io.destroy();
  }
}
