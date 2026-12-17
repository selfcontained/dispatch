/*
 * One stream facade over both carriers: the caller names a runner, a
 * session on it and a loopback destination, and gets a byte stream to that
 * session's listener plus the listener's lease. The built-in runner's
 * stream runs over a second connection to the child's socket; an enrolled
 * runner's over its own outbound carrier. Callers never dial targets and
 * never branch on which kind of runner it is.
 */
import type { Duplex } from "node:stream";
import {
  RunnerCallError,
  sessionFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import type { LocalRunnerSession } from "@dispatch/runner-client/session";
import {
  canonicalLoopbackHost,
  type PortLease,
} from "@dispatch/runner-client/transport/port-stream";
import type { RemoteRunnerService } from "./enrolled/service.js";
import { runnerIdentities } from "./identity.js";
import { lifecycleCarrier } from "./lifecycle.js";

export type { PortLease } from "@dispatch/runner-client/transport/port-stream";

export type PortConnectInput = {
  /** The session whose processes must own the listener. */
  sessionId: string;
  /** A loopback literal on the runner; `localhost` reads as 127.0.0.1. */
  host: string;
  port: number;
  /** The lease pinned by an earlier connect; a different listener is refused. */
  expectedLease?: PortLease | null;
};

export type PortConnection = { stream: Duplex; lease: PortLease };

export interface PortConnector {
  /**
   * Rejects with a `RunnerCallError`: `unsupported` (runner too old),
   * `forbidden` (destination, internal port or listener ownership),
   * `not_found` (no such session, or nothing listening), `busy`,
   * `unavailable`, `cancelled` or `timeout`.
   */
  connectPort(
    runnerId: string,
    input: PortConnectInput,
    signal?: AbortSignal
  ): Promise<PortConnection>;
}

export function createPortConnector(ports: {
  remote?: Pick<RemoteRunnerService, "connectPort">;
  child?: () => Runner | undefined;
  /** This controller's own loopback ports, refused on the built-in runner. */
  internalPorts?: () => Iterable<number>;
}): PortConnector {
  return {
    async connectPort(runnerId, input, signal) {
      if (!canonicalLoopbackHost(input.host))
        throw new RunnerCallError({
          code: "forbidden",
          message: "Only loopback destinations may be connected.",
        });
      // The identity snapshot loads at startup, so a runner enrolled since
      // is missing from it: only the built-in runner is decided here, and
      // the enrolled service checks its own live, approved registration.
      const identity = runnerIdentities.current.runners.find(
        (runner) => runner.id === runnerId
      );
      if (identity?.revoked)
        throw new RunnerCallError({
          code: "unavailable",
          message: "The session runner is unavailable.",
        });
      if (identity?.builtIn) {
        if (new Set(ports.internalPorts?.() ?? []).has(input.port))
          throw new RunnerCallError({
            code: "forbidden",
            message: "This port is an internal endpoint of this server.",
          });
        const child = lifecycleCarrier(ports.child?.()) as
          | (Runner & Partial<Pick<LocalRunnerSession, "connectPort">>)
          | undefined;
        if (!child?.connectPort)
          throw new RunnerCallError({
            code: "unavailable",
            message: "The session runner is unavailable.",
          });
        // The child is this server's own build; an older one answers
        // `unsupported` for the operation itself.
        return child.connectPort(
          {
            session: sessionFromWire(input.sessionId),
            host: input.host,
            port: input.port,
            expectedLease: input.expectedLease,
          },
          signal
        );
      }
      if (!ports.remote)
        throw new RunnerCallError({
          code: "unavailable",
          message: "The session runner is unavailable.",
        });
      return ports.remote.connectPort(runnerId, input, signal);
    },
  };
}
