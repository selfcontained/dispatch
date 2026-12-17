/*
 * `port.connect` and `port.cancel` on a runner, and the runner's end of each
 * granted stream. A grant names one session's loopback listener, pinned to
 * the listener's process (pid and start time). It is consumed once, by the
 * data carrier that presents its token while the control connection that
 * asked for it is still open; unused, it expires after 15 seconds.
 *
 * The runner dials the target only after consuming the grant, and verifies
 * the connected peer is the leased process before sending READY: a listener
 * that changed hands between the check and the connect is refused, never
 * forwarded. Fail closed throughout; there is no override.
 */
import { connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  RunnerCallError,
  sessionToWire,
  type Req,
  type Res,
  type SessionHandle,
} from "@dispatch/runner-protocol/contract";
import {
  canonicalLoopbackHost,
  validPort,
  PortStream,
  PORT_GRANT_MS,
  PORT_HANDSHAKE_MS,
  type PortClock,
} from "@dispatch/runner-client/transport/port-stream";
import {
  sameLease,
  type PortOwnership,
  type ProcessLease,
  type SessionProcesses,
} from "./ownership.js";
import type { ConnectionContext } from "../../handlers.js";

export type PortServiceOptions = {
  ownership: PortOwnership;
  /** A session's processes; null when this runner does not hold it. */
  sessionProcesses(session: SessionHandle): Promise<SessionProcesses | null>;
  /** This runner's own and configured internal endpoints, read per request. */
  deniedPorts(): Iterable<number>;
  /**
   * Enrolled carriers: open the outbound data carrier for a consumed grant.
   * Without it the caller dials in (the local carrier) with `acceptLocal`.
   */
  dial?(token: string, signal: AbortSignal): Promise<Duplex>;
  /** Injectable for tests; dials the verified numeric literal, no DNS. */
  connect?(host: string, port: number): Socket;
  clock?: PortClock;
  limits?: { grants?: number; streams?: number };
  /** How long to wait for the listener to accept before verifying it. */
  peerWaitMs?: number;
  log?(message: string): void;
};

type Grant = {
  token: string;
  session: string;
  host: string;
  port: number;
  lease: ProcessLease;
  state: "pending" | "active";
  expire(): void;
  /** Ends the grant and anything it opened. */
  end(): void;
  /** Forgets a grant whose stream finished by itself. */
  release(): void;
};

const realClock: PortClock = {
  after(ms, callback) {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

const forbidden = (message: string) =>
  new RunnerCallError({ code: "forbidden", message });

export class PortService {
  private readonly grants = new Map<string, Grant>();
  private readonly clock: PortClock;
  private closed = false;

  constructor(private readonly options: PortServiceOptions) {
    this.clock = options.clock ?? realClock;
  }

  /** Pending and active grants, for tests and health. */
  get size() {
    return { pending: this.count("pending"), active: this.count("active") };
  }

  private count(state: Grant["state"]) {
    let total = 0;
    for (const grant of this.grants.values())
      if (grant.state === state) total++;
    return total;
  }

  readonly calls = {
    "port.connect": (
      input: Req<"port.connect">,
      context: ConnectionContext
    ): Promise<Res<"port.connect">> => this.grant(input, context),
    "port.cancel": async ({
      token,
    }: Req<"port.cancel">): Promise<Res<"port.cancel">> => {
      const grant = this.grants.get(token);
      if (!grant) return { cancelled: false };
      grant.end();
      return { cancelled: true };
    },
  };

  private async grant(
    input: Req<"port.connect">,
    context: ConnectionContext
  ): Promise<Res<"port.connect">> {
    if (this.closed)
      throw new RunnerCallError({
        code: "unavailable",
        message: "The runner is stopping.",
      });
    const host = canonicalLoopbackHost(input.host);
    if (!host) throw forbidden("Only loopback destinations may be connected.");
    if (!validPort(input.port))
      throw new RunnerCallError({ code: "invalid", message: "Invalid port." });
    if (new Set(this.options.deniedPorts()).has(input.port))
      throw forbidden("This port is an internal endpoint of the runner.");
    if (input.token.length < 16 || input.token.length > 128)
      throw new RunnerCallError({ code: "invalid", message: "Invalid token." });
    if (this.grants.has(input.token))
      throw new RunnerCallError({ code: "invalid", message: "Token in use." });
    this.checkLimits();
    const processes = await this.options.sessionProcesses(input.session);
    if (!processes || processes.roots.length + (processes.marker ? 1 : 0) === 0)
      throw new RunnerCallError({
        code: "not_found",
        message: "The session has no running processes on this runner.",
      });
    const listeners = await this.options.ownership.listeners(
      host,
      input.port,
      input.expectedLease ?? undefined
    );
    if (listeners === null)
      throw forbidden("The listener's owner cannot be verified.");
    if (!listeners.length)
      throw new RunnerCallError({
        code: "not_found",
        message: "Nothing is listening on that port.",
      });
    const owned: ProcessLease[] = [];
    for (const lease of listeners)
      if (await this.options.ownership.inSession(lease, processes))
        owned.push(lease);
    if (!owned.length)
      throw forbidden("The listener does not belong to this session.");
    const expected = input.expectedLease;
    const lease = expected
      ? owned.find((candidate) => sameLease(candidate, expected))
      : owned[0];
    if (!lease) throw forbidden("The listener changed since it was pinned.");
    if (context.signal?.aborted)
      throw new RunnerCallError({ code: "cancelled", message: "Cancelled" });
    // The asynchronous checks above may have raced a duplicate or a close.
    if (this.closed || this.grants.has(input.token) || context.closed?.aborted)
      throw new RunnerCallError({
        code: "unavailable",
        message: "The grant could not be recorded.",
      });
    // Concurrent grants may have filled the caps while this one was checked.
    this.checkLimits();
    this.record(input, host, lease, context.closed);
    if (this.options.dial) setImmediate(() => this.dialOut(input.token));
    return { accepted: true, lease };
  }

  private checkLimits(): void {
    const limits = this.options.limits;
    if (this.count("pending") >= (limits?.grants ?? 64))
      throw new RunnerCallError({
        code: "busy",
        message: "Too many pending port connections.",
      });
    if (this.count("active") >= (limits?.streams ?? 128))
      throw new RunnerCallError({
        code: "busy",
        message: "Too many open port connections.",
      });
  }

  private record(
    input: Req<"port.connect">,
    host: string,
    lease: ProcessLease,
    owner: AbortSignal | undefined
  ) {
    const token = input.token;
    const teardown = new Set<() => void>();
    let expire = () => {};
    const release = () => {
      if (this.grants.get(token) !== grant) return false;
      this.grants.delete(token);
      expire();
      owner?.removeEventListener("abort", end);
      return true;
    };
    const end = () => {
      if (release()) for (const close of teardown) close();
    };
    const grant: Grant & { teardown: Set<() => void> } = {
      token,
      session: sessionToWire(input.session),
      host,
      port: input.port,
      lease,
      state: "pending",
      expire: () => expire(),
      end,
      release: () => void release(),
      teardown,
    };
    this.grants.set(token, grant);
    expire = this.clock.after(PORT_GRANT_MS, () => {
      if (grant.state === "pending") end();
    });
    // The grant belongs to the control connection that asked for it.
    owner?.addEventListener("abort", end, { once: true });
  }

  /** Consume a pending grant: it can be taken exactly once. */
  private take(token: string): (Grant & { teardown: Set<() => void> }) | null {
    const grant = this.grants.get(token) as
      | (Grant & { teardown: Set<() => void> })
      | undefined;
    if (!grant || grant.state !== "pending") return null;
    grant.state = "active";
    grant.expire();
    return grant;
  }

  /**
   * The local carrier's data connection, after its nonce-checked preface:
   * the bytes already read after the preface are the start of its frames.
   */
  acceptLocal(carrier: Duplex, token: string, initial: Buffer) {
    const stream = new PortStream(carrier, "runner", {
      initial,
      clock: this.clock,
    });
    stream.on("error", () => {});
    const grant = this.take(token);
    if (!grant) return stream.refuse("forbidden", "Unknown or used grant.");
    void this.serve(grant, stream);
  }

  private async dialOut(token: string) {
    const grant = this.take(token);
    if (!grant) return;
    const abort = new AbortController();
    grant.teardown.add(() => abort.abort());
    let carrier: Duplex;
    try {
      carrier = await this.options.dial!(token, abort.signal);
    } catch (error) {
      this.options.log?.(
        `Port tunnel could not connect: ${(error as Error).message}`
      );
      return grant.end();
    }
    if (abort.signal.aborted) {
      carrier.destroy();
      return;
    }
    const stream = new PortStream(carrier, "runner", { clock: this.clock });
    stream.on("error", () => {});
    await this.serve(grant, stream);
  }

  private async serve(
    grant: Grant & { teardown: Set<() => void> },
    stream: PortStream
  ) {
    grant.teardown.add(() => stream.destroy());
    stream.once("close", () => grant.release());
    // A carrier that failed already (bad coalesced bytes, early close) must
    // not cost a dial to the target.
    if (stream.destroyed) return;
    let target: Socket;
    try {
      target = await this.dial(grant);
    } catch (error) {
      return stream.refuse(
        "unavailable",
        `The target did not accept the connection (${(error as NodeJS.ErrnoException).code ?? "failed"}).`
      );
    }
    grant.teardown.add(() => target.destroy());
    target.on("error", () => target.destroy());
    if (stream.destroyed) return target.destroy();
    let verified: true | string;
    try {
      verified = await this.verifyPeer(grant, target);
    } catch {
      // serve() runs detached: a rejection here would end the runner.
      verified = "The connected peer cannot be verified.";
    }
    if (verified !== true) {
      target.destroy();
      return stream.refuse("forbidden", verified);
    }
    if (stream.destroyed) return target.destroy();
    stream.accept();
    // Half-close in each direction: FIN ends the target's writes, and the
    // target's end sends FIN. Either side's abort resets both.
    target.pipe(stream);
    stream.pipe(target);
    target.once("close", (hadError) => {
      if (hadError || !stream.writableEnded) stream.destroy();
    });
    stream.once("close", () => {
      if (stream.errored || !target.writableEnded) return target.destroy();
      // Graceful: let the target flush what it was written, then go.
      const cancel = this.clock.after(5_000, () => target.destroy());
      target.once("close", cancel);
    });
  }

  private dial(grant: Grant): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = this.options.connect
        ? this.options.connect(grant.host, grant.port)
        : netConnect({
            host: grant.host,
            port: grant.port,
            // A validated numeric literal: Node dials it without DNS.
            allowHalfOpen: true,
          });
      const cancel = this.clock.after(PORT_HANDSHAKE_MS, () => {
        socket.destroy();
        reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
      });
      socket.once("error", (error) => {
        cancel();
        reject(error);
      });
      socket.once("connect", () => {
        cancel();
        socket.removeAllListeners("error");
        resolve(socket);
      });
    });
  }

  /** True, or why the connected peer is not the leased process. */
  private async verifyPeer(
    grant: Grant,
    target: Socket
  ): Promise<true | string> {
    const tuple = {
      localAddress: target.localAddress ?? "",
      localPort: target.localPort ?? 0,
      remoteAddress: target.remoteAddress ?? "",
      remotePort: target.remotePort ?? 0,
    };
    if (!tuple.localPort || !tuple.remotePort)
      return "The connection's endpoints cannot be read.";
    const deadline = Date.now() + (this.options.peerWaitMs ?? 2_000);
    for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
      const peers = await this.options.ownership.peers(tuple, grant.lease);
      if (peers === null) return "The connected peer cannot be verified.";
      if (peers.some((peer) => sameLease(peer, grant.lease))) return true;
      if (peers.length) return "The listener changed hands before connecting.";
      // Not accepted yet: the kernel holds it in the listen backlog.
      if (Date.now() >= deadline || target.destroyed)
        return "The listener did not accept the connection in time.";
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  /** End every grant and stream. */
  close() {
    this.closed = true;
    for (const grant of [...this.grants.values()]) grant.end();
  }
}
