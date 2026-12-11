import { expect, it, describe } from "vitest";
import { parseMcpInventory } from "../src/host/mcp-inventory.js";
describe("MCP inventory boundary", () => {
  it("projects metadata and keeps known empty distinct from unknown", () => {
    const value = parseMcpInventory({
      version: 1,
      secret: "secret",
      servers: [
        {
          name: "empty",
          state: "connected",
          toolsState: "known",
          tools: [],
          config: "secret",
        },
        {
          name: "unknown",
          state: "pending",
          toolsState: "unknown",
          tools: null,
        },
        {
          name: "with-tools",
          state: "connected",
          toolsState: "known",
          tools: [
            { name: "read", description: "Reads", inputSchema: "secret" },
          ],
        },
      ],
    });
    expect(value.servers[0]!.tools).toEqual([]);
    expect(value.servers[1]!.tools).toBeNull();
    expect(JSON.stringify(value)).not.toContain("secret");
  });
  it.each([
    {},
    { version: 2, servers: [] },
    {
      version: 1,
      servers: [
        { name: "bad", state: "connected", toolsState: "unknown", tools: [] },
      ],
    },
  ])("rejects invalid schema", (value) =>
    expect(() => parseMcpInventory(value)).toThrow()
  );
});
