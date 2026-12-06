import { Duplex, PassThrough } from "node:stream";
import { vi } from "vitest";
import {
  LocalSocketConnection,
  jsonLines,
  type SocketRequest,
} from "../../../runner-client/src/transport/local-socket.js";
import { LocalRunnerSession } from "../../../runner-client/src/session/local-runner.js";
import type { RunnerDescription } from "@dispatch/runner-protocol/contract";

/** Real session/framing over memory streams; tests decide when requests receive acknowledgements. */
export function scriptedCarrier() {
  const requests: SocketRequest[] = [];
  const waiting: Array<(request: SocketRequest) => void> = [];
  const blobs: unknown[] = [];
  const blobWaiters: Array<(frame: unknown) => void> = [];
  let incoming: PassThrough;
  let socket: Duplex;
  const connections: Duplex[] = [];
  const dial = vi
    .spyOn(LocalSocketConnection, "connect")
    .mockImplementation(async () => {
      incoming = new PassThrough();
      const outgoing = new PassThrough();
      socket = Duplex.from({ readable: incoming, writable: outgoing });
      socket.on("error", () => {});
      outgoing.on("error", () => {});
      incoming.on("error", () => {});
      connections.push(socket);
      jsonLines(outgoing, (frame) => {
        if (
          frame &&
          typeof frame === "object" &&
          "type" in frame &&
          frame.type === "blob"
        ) {
          blobs.push(frame);
          blobWaiters.shift()?.(frame);
          return;
        }
        if (!(frame && typeof frame === "object" && "op" in frame)) return;
        const request = frame as SocketRequest;
        if (request.op === "runner.describe") {
          incoming.write(
            JSON.stringify({
              id: request.id,
              ok: true,
              value: {
                runnerId: "local",
                displayName: "Local",
                build: { version: "fixture" },
                protocol: 1,
                engines: [],
                capabilities: {},
              },
            }) + "\n"
          );
          return;
        }
        requests.push(request);
        waiting.shift()?.(request);
      });
      const connection = LocalSocketConnection.fromAuthenticatedSocket(socket);
      // The public duplex factory defaults to TLS. Select the local path-blob
      // mode without adding a product export solely for a test transport.
      Reflect.set(connection, "enrolled", undefined);
      return connection;
    });
  const session = new LocalRunnerSession({
    description: {} as RunnerDescription,
  });
  let epoch = 0;
  const replace = () =>
    session.setEndpoint({ socket: "memory", nonce: String(++epoch) });
  replace();
  return {
    session,
    requests,
    blobs,
    blobSent: () =>
      new Promise<unknown>((resolve) => blobWaiters.push(resolve)),
    replace,
    ready: () => session.call("runner.describe", {}, { wait: true }),
    sent: () => new Promise<SocketRequest>((resolve) => waiting.push(resolve)),
    ack(request: SocketRequest, value: unknown) {
      incoming.write(
        JSON.stringify({ id: request.id, ok: true, value }) + "\n"
      );
    },
    reject(request: SocketRequest, code: string) {
      incoming.write(
        JSON.stringify({
          id: request.id,
          ok: false,
          error: { code, message: code },
        }) + "\n"
      );
    },
    disconnect() {
      socket.destroy();
      session.setEndpoint(null);
    },
    close() {
      session.close();
      for (const stream of connections) stream.destroy();
      dial.mockRestore();
    },
  };
}
