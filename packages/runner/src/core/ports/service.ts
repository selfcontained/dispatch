/*
 * `port.connect` and `port.cancel` on a runner, and the runner's end of each
 * granted stream. A grant names one destination as this runner reaches it.
 * It is consumed once, by the data carrier that presents its token while
 * the control connection that asked for it is still open; unused, it
 * expires after 15 seconds. The runner dials the destination only after
 * consuming the grant.
 */
import { connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  RunnerCallError,
  type Req,
  type Res,
} from "@dispatch/runner-protocol/contract";
import {
  canonicalPortHost,
  validPort,
  PortStream,
  PORT_GRANT_MS,
  PORT_HANDSHAKE_MS,
  type PortClock,
} from "@dispatch/runner-client/transport/port-stream";
import type { ConnectionContext } from "../../handlers.js";

export type PortServiceOptions = {
  /**
   * Enrolled carriers: open the outbound data carrier for a consumed grant.
   * Without it the caller dials in (the local carrier) with `acceptLocal`.
   */
  dial?(token: string, signal: AbortSignal): Promise<Duplex>;
  /** Injectable for tests. */
  connect?(host: string, port: number): Socket;
  clock?: PortClock;
  limits?: { grants?: number; streams?: number };
  log?(message: string): void;
};

type Grant = {
  token: string;
  host: string;
  port: number;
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
    const host = canonicalPortHost(input.host);
    if (!host)
      throw new RunnerCallError({ code: "invalid", message: "Invalid host." });
    if (!validPort(input.port))
      throw new RunnerCallError({ code: "invalid", message: "Invalid port." });
    if (input.token.length < 16 || input.token.length > 128)
      throw new RunnerCallError({ code: "invalid", message: "Invalid token." });
    if (this.grants.has(input.token))
      throw new RunnerCallError({ code: "invalid", message: "Token in use." });
    if (context.signal?.aborted)
      throw new RunnerCallError({ code: "cancelled", message: "Cancelled" });
    if (context.closed?.aborted)
      throw new RunnerCallError({
        code: "unavailable",
        message: "The grant could not be recorded.",
      });
    this.checkLimits();
    this.record(input, host, context.closed);
    if (this.options.dial) setImmediate(() => this.dialOut(input.token));
    return { accepted: true };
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
      host,
      port: input.port,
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
      // Nothing answering at the destination is the dev server's problem,
      // not the runner's: `unavailable` would read as the runner being down.
      return stream.refuse(
        "not_found",
        `The target did not accept the connection (${(error as NodeJS.ErrnoException).code ?? "failed"}).`
      );
    }
    grant.teardown.add(() => target.destroy());
    target.on("error", () => target.destroy());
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

  /** End every grant and stream. */
  close() {
    this.closed = true;
    for (const grant of [...this.grants.values()]) grant.end();
  }
}
