import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { X509Certificate } from "node:crypto";
import type { Duplex } from "node:stream";
import { Carrier } from "@dispatch/runner-client/transport/websocket";
import { authenticateTunnelServer } from "@dispatch/runner-client/transport/tunnel";

/** Carrier fixture for the independent reference operation client. The lane
 * issues all of its own certificates; production uses enrolled fingerprints. */
export function listenTunnel(
  credentials: { cert: string; key: string; ca: string },
  host: string,
  accepted: (io: Duplex) => void
) {
  const app = Fastify({
    https: { cert: credentials.cert, key: credentials.key },
    forceCloseConnections: true,
  });
  const port = (async () => {
    await app.register(websocket);
    app.get("/runner/v1/tunnel", { websocket: true }, (raw, request) => {
      const carrier = new Carrier(
        (data) => raw.send(data),
        (code) => raw.close(code),
        () => raw.terminate(),
        () => raw.bufferedAmount
      );
      raw.on("message", (data) =>
        carrier.deliver(Array.isArray(data) ? Buffer.concat(data) : data)
      );
      raw.on("close", () => carrier.emit("close"));
      raw.on("error", () => carrier.emit("error"));
      const ca = new X509Certificate(credentials.ca);
      authenticateTunnelServer(carrier, {
        origin: `https://${request.headers.host}`,
        epoch: 1,
        identify: (cert) => cert.checkIssued(ca) && cert.verify(ca.publicKey),
        refused: () => {},
        accepted,
      });
    });
    await app.listen({ port: 0, host });
    const address = app.server.address();
    return typeof address === "object" && address ? address.port : 0;
  })();
  return { port, close: () => app.close() };
}
