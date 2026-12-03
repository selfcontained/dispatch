import { afterEach, expect, it, vi } from "vitest";
import { HostClient } from "../src/host-client.js";
import { hostMessage } from "@dispatch/runner-protocol/contract";

afterEach(() => vi.restoreAllMocks());
it.each([false, true])(
  "keeps native inventory reasons on the shared client (remote=%s)",
  async (remote) => {
    for (const engine of [
      "antigravity",
      "opencode",
      "claude",
      "codex",
    ] as const) {
      const client = new HostClient({ remote } as never);
      Object.assign(client, {
        lastWelcome: { engine, running: true, mcpInventorySupported: false },
      });
      vi.spyOn(client, "isConnected").mockReturnValue(true);
      const result = await client.getMcpInventory("fixture");
      expect(result).toEqual({
        agentId: "fixture",
        status: "unsupported",
        inventory: null,
        ...(engine === "antigravity" || engine === "opencode"
          ? { unsupportedEngine: engine }
          : {}),
      });
      expect(
        hostMessage.check({
          type: "mcp_inventory_result",
          id: "inventory",
          result,
        })
      ).toBe(true);
      vi.spyOn(client, "isConnected").mockReturnValue(false);
      expect(await client.getMcpInventory("fixture")).toEqual({
        agentId: "fixture",
        status: "offline",
        inventory: null,
      });
    }
  }
);
