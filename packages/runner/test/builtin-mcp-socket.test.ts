import { expect, it, vi } from "vitest";
import { Duplex, PassThrough } from "node:stream";
import type { AgentMcpInput } from "@dispatch/runner-protocol/contract";
import type { UpcallSender } from "@dispatch/runner-client/transport/local-socket";
import { LocalSocketConnection } from "@dispatch/runner-client/transport/local-socket";
import { serveOperationSocket } from "../src/local/socket-server.js";
import { createMcpEndpoint } from "../src/local/mcp-endpoint.js";

it.each(["new", "resumed", "job", "reviewer", "child"])(
  "connects built-in %s MCP only after the private socket nonce",
  async (kind) => {
    const left = new PassThrough(),
      right = new PassThrough();
    const controller = Duplex.from({ readable: left, writable: right });
    const runner = Duplex.from({ readable: right, writable: left });
    controller.on("error", () => {});
    runner.on("error", () => {});
    const endpoint = await createMcpEndpoint();
    const connected = vi.fn((sender: UpcallSender) =>
      endpoint.relay.connect(sender)
    );
    serveOperationSocket(
      runner,
      { kind: "local", nonce: "spawn-secret" },
      {
        "runner.health": () => ({
          version: "test",
          sessions: 0,
          working: 0,
          cpuPercent: null,
          memoryUsed: 0,
          memoryTotal: 0,
        }),
      },
      undefined,
      undefined,
      connected
    );
    const client = LocalSocketConnection.fromAuthenticatedSocket(controller);
    const seen = vi.fn(
      async (input: AgentMcpInput) =>
        new Response(input.body, {
          headers: { "content-type": "application/json" },
        })
    );
    client.onUpcall(seen);
    try {
      expect(connected).not.toHaveBeenCalled();
      controller.write(
        JSON.stringify({ nonce: "spawn-secret", streamCredit: true }) + "\n"
      );
      await client.call("runner.health", {});
      expect(connected).toHaveBeenCalledTimes(1);
      const path =
        kind === "job"
          ? "/mcp/jobs/11111111-1111-1111-1111-111111111111/agt_test"
          : "/mcp/agt_test";
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const response = await fetch(endpoint.origin + path, {
        method: "POST",
        headers: { authorization: "Bearer scoped", connection: "close" },
        body,
      });
      expect(await response.text()).toBe(body);
      expect(seen).toHaveBeenCalledWith(
        expect.objectContaining({ path, authorization: "Bearer scoped", body }),
        expect.anything()
      );
    } finally {
      client.close();
      runner.destroy();
      await endpoint.close();
    }
  }
);
