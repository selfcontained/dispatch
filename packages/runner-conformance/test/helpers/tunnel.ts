import WebSocket from "ws";
import { Carrier } from "@dispatch/runner-client/transport/websocket";
import {
  authenticateTunnelClient,
  tunnelProtocol,
} from "@dispatch/runner-client/transport/tunnel";
import { runnerHttpsListener } from "../../../../apps/server/src/runners/https-listener.js";
import { createRunnerArtifactSource } from "../../../../apps/server/src/server/runner-artifacts.js";
const build = { revision: null, version: "", compiled: false };
export const listenerFactory = runnerHttpsListener({
  build,
  artifacts: () => createRunnerArtifactSource({ ...build, revision: "" }),
});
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
