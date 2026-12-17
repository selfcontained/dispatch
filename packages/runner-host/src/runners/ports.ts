/*
 * One stream facade over both carriers: the caller names a runner, a
 * session on it and a destination the runner dials, and gets a byte stream
 * to it. The built-in runner's stream runs over a second connection to the
 * child's socket; an enrolled runner's over its own outbound carrier.
 * Callers never dial targets and never branch on which kind of runner it is.
 */
import type { Duplex } from "node:stream";
import {
  RunnerCallError,
  sessionFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import type { LocalRunnerSession } from "@dispatch/runner-client/session";
import type { RemoteRunnerService } from "./enrolled/service.js";
import { runnerIdentities } from "./identity.js";
import { lifecycleCarrier } from "./lifecycle.js";

export type PortConnectInput = {
  /** The session the preview belongs to. */
  sessionId: string;
  /** An IP literal or host name, as the runner reaches it. */
  host: string;
  port: number;
};

export type PortConnection = { stream: Duplex };

export interface PortConnector {
  /**
   * Rejects with a `RunnerCallError`: `unsupported` (runner too old),
   * `invalid` (host or port), `busy`, `unavailable`, `cancelled` or
   * `timeout`.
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
}): PortConnector {
  return {
    async connectPort(runnerId, input, signal) {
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
