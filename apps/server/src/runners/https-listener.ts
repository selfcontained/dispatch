import {
  RUNNER_PORT_TUNNEL_PATH as PORT_TUNNEL_PATH,
  RUNNER_PORT_TUNNEL_PROTOCOL as portTunnelProtocol,
  RUNNER_TUNNEL_PROTOCOL,
} from "@dispatch/runner-protocol/distribution";
import Fastify, { type FastifyInstance } from "fastify";
import { SUPPORTED_CONTRACT_VERSIONS } from "@dispatch/runner-protocol/contract";
import websocket from "@fastify/websocket";
import rateLimit from "@fastify/rate-limit";
import type {
  RunnerListenerFactory,
  RunnerListenerContext,
  RunnerTunnelClock,
} from "@dispatch/runner-host";
import { registerRunnerArtifacts } from "../routes/runner-artifacts.js";
import { registerRunnerInstaller } from "../routes/runner-installer.js";
import { registerRunnerConnectBootstrap } from "../routes/runners.js";

/** Only these route registrars are used on the runner port. Tests enumerate
 * Fastify's effective routes, including automatic HEAD, independently. */
export const RUNNER_PORT_ROUTES = [
  ["GET", "/ping"],
  ["GET", "/install"],
  ["GET", "/runner/v1/ca"],
  ["POST", "/runner/v1/pair"],
  ["GET", "/runner/v1/tunnel"],
  ["GET", "/runner/v1/preview-tunnel"],
  ["POST", "/api/runners/connect"],
  ["GET", "/api/runners/connect/:id"],
  ["POST", "/api/v1/runners/connect"],
  ["GET", "/api/v1/runners/connect/:id"],
  ["GET", "/api/v1/runner-artifacts/:revision/:file"],
  [
    "GET",
    "/api/v1/runner-artifacts/:revision/update/:version/linux/:arch/:sha256/:file",
  ],
  ["GET", "/api/v1/runner-artifacts/update/:version/linux/:arch/:sha256/:file"],
] as const;

export function runnerHttpsListener(deps: {
  changed?: () => void;
  build: { revision: string | null; version: string; compiled: boolean };
  artifacts(): ReturnType<typeof registerRunnerArtifacts>;
  observe?: (app: FastifyInstance) => void;
  clock?: RunnerTunnelClock;
  log?: Pick<Console, "warn">;
}): RunnerListenerFactory {
  return async (context, service, tunnel, portTunnel) => {
    let desired = context;
    let served = context;
    let address = 0;
    let host = "";
    let stopped = false;
    let rebuilding: Promise<void> | undefined;
    let releaseRetry: (() => void) | undefined;
    const connections = new Set<{ destroy(): void }>();
    const httpSockets = new WeakSet<object>();
    const tunnels = new Set<{ terminate(): void }>();
    // Port carriers end with the listener that accepted them.
    const portTunnels = new Set<{ terminate(): void }>();
    // No registration identity is available before HTTP and the signed hello.
    // Deduplicate those anonymous attempts by peer address across rebuilds.
    const legacyPeers = new Set<string>();
    const peerAddress = (socket: object) =>
      "remoteAddress" in socket && typeof socket.remoteAddress === "string"
        ? socket.remoteAddress
        : undefined;
    const legacyAttempt = (peerAddress: string | undefined) => {
      const peer = peerAddress ?? "unknown";
      if (legacyPeers.has(peer)) return;
      if (legacyPeers.size >= 256) {
        const oldest = legacyPeers.values().next().value;
        if (oldest !== undefined) legacyPeers.delete(oldest);
      }
      legacyPeers.add(peer);
      (deps.log ?? console).warn(
        `Runner port rejected a pre-tunnel or invalid TLS/HTTP connection from ${peer}; enrolled offline runners may need an update.`
      );
    };
    const create = async (context: RunnerListenerContext) => {
      const app = Fastify({
        https: { cert: context.cert, key: context.key },
        bodyLimit: 16 * 1024,
        forceCloseConnections: true,
        requestTimeout: 30_000,
        connectionTimeout: 30_000,
      });
      app.addHook("onRequest", async (request) => {
        httpSockets.add(request.raw.socket);
      });
      deps.observe?.(app as unknown as FastifyInstance);
      await app.register(rateLimit, { global: false });
      await app.register(websocket, {
        options: {
          maxPayload: 2 * 1024 * 1024,
          // Port frames are already bounded; never compress either carrier.
          perMessageDeflate: false,
          handleProtocols: (protocols) => {
            if (protocols.has(portTunnelProtocol)) return portTunnelProtocol;
            for (
              let contract = SUPPORTED_CONTRACT_VERSIONS.max;
              contract >= SUPPORTED_CONTRACT_VERSIONS.updateOnlyMin;
              contract--
            ) {
              const protocol = `${RUNNER_TUNNEL_PROTOCOL}.${contract}`;
              if (protocols.has(protocol)) return protocol;
            }
            // Upgrade a recognizable future/old carrier so signed hello can
            // return a recorded refusal instead of an opaque HTTP failure.
            return (
              [...protocols].find((value) =>
                value.startsWith(`${RUNNER_TUNNEL_PROTOCOL}.`)
              ) ?? false
            );
          },
        },
      });
      app.get("/ping", async () => ({ status: "ok" }));
      app.get(
        "/runner/v1/ca",
        { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
        async () => ({ ca: service.publicCa() })
      );
      app.post(
        "/runner/v1/pair",
        { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
        async (request, reply) => {
          const { code, publicKey } = (request.body ?? {}) as {
            code?: unknown;
            publicKey?: unknown;
          };
          try {
            return await service.pair(code, publicKey);
          } catch {
            return reply.code(400).send({ error: "Pairing rejected." });
          }
        }
      );
      registerRunnerArtifacts(
        app as unknown as FastifyInstance,
        deps.build,
        undefined,
        deps.artifacts()
      );
      registerRunnerInstaller(app as unknown as FastifyInstance, {
        runners: service,
        artifacts: deps.artifacts(),
        build: deps.build,
        runnerPort: true,
      });
      registerRunnerConnectBootstrap(app as unknown as FastifyInstance, {
        created: deps.changed,
        expired: deps.changed,
        runners: service,
        runnerPort: true,
      });
      app.get("/runner/v1/tunnel", { websocket: true }, (socket, request) => {
        tunnels.add(socket);
        socket.once("close", () => tunnels.delete(socket));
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
      app.get(PORT_TUNNEL_PATH, { websocket: true }, (socket, request) => {
        if (!portTunnel || socket.protocol !== portTunnelProtocol)
          return socket.close(4400);
        portTunnels.add(socket);
        socket.once("close", () => portTunnels.delete(socket));
        portTunnel(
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
      app.server.on("connection", (socket) => {
        socket.prependOnceListener("timeout", () => {
          if (!httpSockets.has(socket)) legacyAttempt(peerAddress(socket));
        });
        connections.add(socket);
        service.reached(
          "localAddress" in socket && typeof socket.localAddress === "string"
            ? socket.localAddress
            : undefined
        );
        socket.once("close", () => connections.delete(socket));
      });
      app.server.prependListener("clientError", (_error, socket) => {
        legacyAttempt(peerAddress(socket));
        socket.destroy();
      });
      app.server.prependListener("tlsClientError", (_error, socket) =>
        legacyAttempt(peerAddress(socket))
      );
      return app;
    };
    let app = await create(context);
    const close = async () => {
      for (const tunnel of tunnels) tunnel.terminate();
      for (const tunnel of portTunnels) tunnel.terminate();
      for (const socket of connections) socket.destroy();
      await app.close();
    };
    const equal = (a: RunnerListenerContext, b: RunnerListenerContext) =>
      a.cert === b.cert && a.key === b.key && a.ca === b.ca;
    const rebuild = async () => {
      while (!stopped && !equal(served, desired)) {
        await close();
        const next = desired;
        try {
          app = await create(next);
          await app.listen({ port: address, host });
          served = next;
        } catch (error) {
          (deps.log ?? console).warn(
            "Runner HTTPS certificate refresh could not bind; retrying",
            error
          );
          await new Promise<void>((resolve) => {
            const cancel =
              deps.clock?.after(1_000, resolve) ??
              (() => {
                const timer = setTimeout(resolve, 1_000);
                return () => clearTimeout(timer);
              })();
            releaseRetry = () => {
              cancel();
              resolve();
            };
          });
          releaseRetry = undefined;
        }
      }
    };
    return {
      start: async (port, bindHost) => {
        host = bindHost;
        await app.listen({ port, host });
        const value = app.server.address();
        address = value && typeof value === "object" ? value.port : 0;
      },
      stop: async () => {
        stopped = true;
        releaseRetry?.();
        await rebuilding;
        await close();
      },
      address: () => address,
      updateContext: async (next) => {
        desired = next;
        if (!rebuilding)
          rebuilding = rebuild().finally(() => {
            rebuilding = undefined;
          });
        await rebuilding;
        while (!stopped && !equal(served, desired)) {
          if (!rebuilding)
            rebuilding = rebuild().finally(() => {
              rebuilding = undefined;
            });
          await rebuilding;
        }
      },
    };
  };
}
