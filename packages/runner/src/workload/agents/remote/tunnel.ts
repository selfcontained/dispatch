import { Carrier } from "@dispatch/runner-client/transport/websocket";
import {
  authenticateTunnelClient,
  tunnelProtocol,
} from "@dispatch/runner-client/transport/tunnel";

/** Bun's native client is required: ws cannot use custom CAs under Bun. */
export function createRunnerTunnel(input: {
  endpoint: URL;
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
  build: { version: string; revision?: string };
}) {
  const raw = new globalThis.WebSocket(
    new URL("/runner/v1/tunnel", input.endpoint).href.replace(
      /^https:/,
      "wss:"
    ),
    {
      protocols: [tunnelProtocol],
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
    }),
  };
}
