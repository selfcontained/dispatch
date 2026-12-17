/*
 * The caller's half of `port.connect`, shared by both carriers: mint the
 * token, ask the runner for a grant, then pair the granted data carrier and
 * wait for READY. A lost acknowledgement, a carrier that never arrives or an
 * abort before READY each cancel the grant on the runner (best effort; an
 * unused grant also expires by itself).
 */
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { connect } from "node:net";
import {
  RunnerCallError,
  type MutationOutcome,
  type Req,
  type Res,
  type SessionHandle,
} from "@dispatch/runner-protocol/contract";
import {
  canonicalLoopbackHost,
  openCallerPortStream,
  portPreface,
  validPort,
  PORT_GRANT_MS,
  PORT_HANDSHAKE_MS,
  type PortLease,
  type PortStream,
} from "./port-stream.js";
import type { LocalEndpoint, LocalSocketConnection } from "./local-socket.js";

export type PortConnectRequest = {
  session: SessionHandle;
  host: string;
  port: number;
  expectedLease?: PortLease | null;
};
export type PortConnection = { stream: PortStream; lease: PortLease };

/** 256 bits, URL-safe; never logged or put in a URL. */
export function mintPortToken(): string {
  return randomBytes(32).toString("base64url");
}

const cancelled = () =>
  new RunnerCallError({ code: "cancelled", message: "Cancelled" });

/** Validate and canonicalize the destination before anything is sent. */
export function portConnectInput(
  request: PortConnectRequest,
  token: string
): Req<"port.connect"> {
  const host = canonicalLoopbackHost(request.host);
  if (!host)
    throw new RunnerCallError({
      code: "forbidden",
      message: "Only loopback destinations may be connected.",
    });
  if (!validPort(request.port))
    throw new RunnerCallError({ code: "invalid", message: "Invalid port." });
  return {
    session: request.session,
    token,
    host,
    port: request.port,
    expectedLease: request.expectedLease ?? null,
  };
}

export async function grantedPortStream(input: {
  grant: () => Promise<
    MutationOutcome<Res<"port.connect">> | Res<"port.connect">
  >;
  /** The data carrier for this grant, once the runner accepted it. */
  carrier: (signal: AbortSignal) => Promise<Duplex>;
  cancel: () => Promise<unknown>;
  signal?: AbortSignal;
}): Promise<PortConnection> {
  if (input.signal?.aborted) throw cancelled();
  const cancelGrant = () => void input.cancel().catch(() => {});
  let outcome: Awaited<ReturnType<typeof input.grant>>;
  try {
    outcome = await input.grant();
  } catch (error) {
    // An aborted or failed call may still have reached the runner, which
    // would then hold a grant (and dial the target) nobody will claim.
    cancelGrant();
    throw error;
  }
  const result =
    "outcome" in outcome
      ? outcome.outcome === "confirmed"
        ? outcome.value
        : undefined
      : outcome;
  if (!result || result.accepted !== true) {
    cancelGrant();
    throw new RunnerCallError({
      code: "unavailable",
      message: "The runner did not confirm the port grant.",
    });
  }
  const lease = { pid: result.lease.pid, startTime: result.lease.startTime };
  const pairing = new AbortController();
  const abort = () => pairing.abort();
  input.signal?.addEventListener("abort", abort, { once: true });
  const deadline = setTimeout(abort, PORT_GRANT_MS + PORT_HANDSHAKE_MS);
  deadline.unref?.();
  let stream: PortStream;
  try {
    const carrier = await input.carrier(pairing.signal);
    stream = await openCallerPortStream(carrier, { signal: pairing.signal });
  } catch (error) {
    cancelGrant();
    if (input.signal?.aborted) throw cancelled();
    if (pairing.signal.aborted)
      throw new RunnerCallError({
        code: "timeout",
        message: "The port connection did not open in time.",
      });
    throw error instanceof RunnerCallError
      ? error
      : new RunnerCallError({
          code: "unavailable",
          message: (error as Error).message,
        });
  } finally {
    clearTimeout(deadline);
    input.signal?.removeEventListener("abort", abort);
  }
  if (input.signal) {
    const close = () => stream.destroy(cancelled());
    if (input.signal.aborted) close();
    else {
      input.signal.addEventListener("abort", close, { once: true });
      stream.once("close", () =>
        input.signal?.removeEventListener("abort", close)
      );
    }
  }
  return { stream, lease };
}

/**
 * The local carrier: the grant on the control connection, then a second
 * connection to the child's socket that presents the spawn nonce and the
 * token in a bounded preface before switching to frames.
 */
export function connectLocalPort(
  endpoint: LocalEndpoint,
  connection: LocalSocketConnection,
  request: PortConnectRequest,
  signal?: AbortSignal
): Promise<PortConnection> {
  const token = mintPortToken();
  const input = portConnectInput(request, token);
  return grantedPortStream({
    signal,
    grant: () => connection.call("port.connect", input, { signal }),
    cancel: () => connection.call("port.cancel", { token }),
    carrier: (pairing) =>
      new Promise<Duplex>((resolve, reject) => {
        const socket = connect(endpoint.socket);
        const fail = (error: Error) => {
          socket.destroy();
          reject(error);
        };
        const abort = () => fail(cancelled());
        if (pairing.aborted) return abort();
        pairing.addEventListener("abort", abort, { once: true });
        socket.once("error", fail);
        socket.once("connect", () => {
          pairing.removeEventListener("abort", abort);
          socket.off("error", fail);
          socket.write(portPreface(endpoint.nonce, token));
          resolve(socket);
        });
      }),
  });
}
