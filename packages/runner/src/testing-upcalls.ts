/** In-memory local nonce and preauthenticated TLS lanes; starts no processes or listeners. */
import { Duplex, PassThrough, Writable } from "node:stream";
import { LocalSocketConnection } from "@dispatch/runner-client/transport/local-socket";
import { serveOperationSocket } from "./local/socket-server.js";
import type {
  AgentMcpInput,
  UpcallHandler,
} from "@dispatch/runner-protocol/contract";
export async function createInProcessUpcallLane(
  lane: "local" | "remote",
  handler: UpcallHandler
) {
  const left = new PassThrough(),
    right = new PassThrough();
  const controller = Duplex.from({ readable: left, writable: right });
  const runner = Duplex.from({ readable: right, writable: left });
  controller.on("error", () => {});
  runner.on("error", () => {});
  controller.once("close", () => runner.destroy());
  runner.once("close", () => controller.destroy());
  const sender = serveOperationSocket(
    runner,
    lane === "local"
      ? { kind: "local", nonce: "secret" }
      : { kind: "enrolled" },
    {
      "runner.health": () => ({
        version: "test",
        sessions: 0,
        working: 0,
        cpuPercent: null,
        memoryUsed: 0,
        memoryTotal: 0,
      }),
    }
  );
  const connection = LocalSocketConnection.fromAuthenticatedSocket(controller);
  connection.onUpcall(handler);
  // Use today's nonce/accept handshake for the local lane; TLS is preauthenticated.
  if (lane === "local")
    controller.write(
      JSON.stringify({ nonce: "secret", streamCredit: true }) + "\n"
    );
  // A successful request proves that the nonce/credit handshake admitted this lane.
  try {
    await connection.call("runner.health", {});
  } catch (error) {
    connection.close();
    runner.destroy();
    throw error;
  }
  const close = () => {
    connection.close();
    runner.destroy();
  };
  const request = async (value: AgentMcpInput, signal?: AbortSignal) => {
    const chunks: Buffer[] = [];
    const result = await sender.request(
      value,
      new Writable({
        write(chunk, _, done) {
          chunks.push(Buffer.from(chunk));
          done();
        },
      }),
      signal
    );
    await result.finished;
    return { head: result.head, body: Buffer.concat(chunks).toString() };
  };
  return { sender, request, connection, runner, close };
}
