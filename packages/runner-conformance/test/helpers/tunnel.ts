import WebSocket from "ws";
import { Carrier } from "@dispatch/runner-client/transport/websocket";
import {
  authenticateTunnelClient,
  tunnelProtocol,
} from "@dispatch/runner-client/transport/tunnel";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import type { RunnerListenerFactory } from "../../../runner-host/src/runners/enrolled/service.js";
export const listenerFactory: RunnerListenerFactory = async (
  context,
  service,
  tunnel
) => {
  const app = Fastify({
    https: { key: context.key, cert: context.cert },
    forceCloseConnections: true,
  });
  await app.register(websocket);
  app.get("/runner/v1/ca", async () => ({ ca: service.publicCa() }));
  app.post("/runner/v1/pair", async (request, reply) => {
    const body = request.body as { code?: unknown; publicKey?: unknown };
    try {
      return await service.pair(body.code, body.publicKey);
    } catch {
      return reply.code(400).send({ error: "Pairing rejected." });
    }
  });
  for (const base of ["/api/runners", "/api/v1/runners"]) {
    app.post(`${base}/connect`, async (request, reply) =>
      reply
        .code(201)
        .send(
          await service.createConnectRequest(
            (request.body as { publicKey: string }).publicKey
          )
        )
    );
    app.get(`${base}/connect/:id`, async (request) =>
      service.pollConnectRequest((request.params as { id: string }).id)
    );
  }
  app.get("/runner/v1/tunnel", { websocket: true }, (socket, request) => {
    tunnel(
      {
        send: (bytes) => socket.send(bytes),
        close: (code) => socket.close(code),
        terminate: () => socket.terminate(),
        get bufferedAmount() {
          return socket.bufferedAmount;
        },
        onMessage: (receive) => {
          socket.on("message", (bytes) =>
            receive(Array.isArray(bytes) ? Buffer.concat(bytes) : bytes)
          );
        },
        onClose: (receive) => {
          socket.on("close", receive);
        },
        onError: (receive) => {
          socket.on("error", receive);
        },
      },
      `https://${request.headers.host}`
    );
  });
  return {
    start: async (port, host) => {
      await app.listen({ port, host });
    },
    stop: () => app.close(),
    address: () => (app.server.address() as { port: number }).port,
    updateContext() {},
  };
};
export async function dialTunnel(input: {
  endpoint: string;
  ca: string;
  cert: string;
  key: string;
}) {
  const origin = new URL(input.endpoint).origin;
  const raw = new WebSocket(
    new URL("/runner/v1/tunnel", origin).href.replace(/^https:/, "wss:"),
    tunnelProtocol,
    { ca: input.ca }
  );
  const carrier = new Carrier(
    (bytes) => raw.send(bytes),
    (code) => raw.close(code),
    () => raw.terminate(),
    () => raw.bufferedAmount
  );
  raw.on("message", (bytes) =>
    carrier.deliver(Array.isArray(bytes) ? Buffer.concat(bytes) : bytes)
  );
  raw.on("close", () => carrier.emit("close"));
  raw.on("error", () => carrier.emit("error"));
  return authenticateTunnelClient(carrier, {
    ...input,
    origin,
    build: { version: "test" },
  });
}
