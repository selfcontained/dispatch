import { CONTRACT_VERSION } from "@dispatch/runner-protocol/contract";
import { RUNNER_TUNNEL_PROTOCOL } from "@dispatch/runner-protocol/distribution";
import { Carrier } from "@dispatch/runner-client/transport/websocket";
import { authenticateTunnelClient } from "@dispatch/runner-client/transport/tunnel";
import {
  authenticatePortTunnelClient,
  portTunnelProtocol,
  PORT_TUNNEL_PATH,
} from "@dispatch/runner-client/transport/port-tunnel";
import type { Duplex } from "node:stream";

/** Bun's native client is required: ws cannot use custom CAs under Bun. */
export function createRunnerTunnel(input: {
  endpoint: URL;
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
  build: { version: string; revision?: string };
  contract?: number;
}) {
  const raw = new globalThis.WebSocket(
    new URL("/runner/v1/tunnel", input.endpoint).href.replace(
      /^https:/,
      "wss:"
    ),
    {
      protocols: [
        `${RUNNER_TUNNEL_PROTOCOL}.${input.contract ?? CONTRACT_VERSION}`,
      ],
      tls: { ca: input.ca, rejectUnauthorized: true },
    }
  );
  raw.binaryType = "arraybuffer";
  const carrier = new Carrier(
    (bytes) => raw.send(bytes),
    (code) => raw.close(code),
    () => raw.terminate(),
    () => raw.bufferedAmount
  );
  raw.addEventListener("message", (event) => carrier.deliver(event.data));
  raw.addEventListener("close", () => carrier.emit("close"));
  raw.addEventListener("error", () =>
    carrier.emit("error", new Error("Runner WebSocket failed"))
  );
  return {
    carrier,
    ready: authenticateTunnelClient(carrier, {
      origin: input.endpoint.origin,
      cert: input.cert.toString(),
      key: input.key.toString(),
      build: input.build,
      contract: input.contract,
    }),
  };
}

/**
 * One outbound data carrier for a consumed port grant, on its own
 * WebSocket beside the control tunnel. The token goes only in the signed
 * hello frame. The controller never negotiates compression for it.
 */
export function createPortTunnel(input: {
  endpoint: URL;
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
  token: string;
  signal?: AbortSignal;
}): Promise<Duplex> {
  if (input.signal?.aborted)
    return Promise.reject(new Error("Port tunnel cancelled"));
  const raw = new globalThis.WebSocket(
    new URL(PORT_TUNNEL_PATH, input.endpoint).href.replace(/^https:/, "wss:"),
    {
      protocols: [portTunnelProtocol],
      tls: { ca: input.ca, rejectUnauthorized: true },
    }
  );
  raw.binaryType = "arraybuffer";
  const carrier = new Carrier(
    (bytes) => raw.send(bytes),
    (code) => raw.close(code),
    () => raw.terminate(),
    () => raw.bufferedAmount
  );
  raw.addEventListener("message", (event) => carrier.deliver(event.data));
  let closed = false;
  const emitClose = () => {
    if (closed) return;
    closed = true;
    carrier.emit("close");
  };
  raw.addEventListener("close", emitClose);
  raw.addEventListener("error", () =>
    carrier.emit("error", new Error("Port tunnel WebSocket failed"))
  );
  // Bun emits neither "close" nor "error" when a CONNECTING socket is
  // terminated, so cancellation closes the carrier itself.
  const abort = () => {
    raw.terminate();
    emitClose();
  };
  input.signal?.addEventListener("abort", abort, { once: true });
  return authenticatePortTunnelClient(carrier, {
    origin: input.endpoint.origin,
    cert: input.cert.toString(),
    key: input.key.toString(),
    token: input.token,
  }).finally(() => input.signal?.removeEventListener("abort", abort));
}
