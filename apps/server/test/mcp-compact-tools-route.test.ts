import { beforeEach, describe, expect, it } from "vitest";

import { COMPACT_TOOL_DESCRIPTIONS } from "../src/shared/mcp/compact-tools.js";
import { useInjectApp } from "./helpers/inject-app.js";

// The served route, end to end: the agent's engine comes from its row, and
// the compact listing must survive the request-tracking wrapper that
// handleMcpRequest installs around every handler.
const ctx = useInjectApp();
let authToken: string;

beforeEach(async () => {
  if (!authToken) {
    const tokenResult = await ctx.pool.query<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'auth_token'"
    );
    authToken = tokenResult.rows[0]!.value;
  }
  await ctx.pool.query("DELETE FROM agents");
});

type ListedTool = {
  name: string;
  description?: string;
  inputSchema: { properties?: Record<string, { description?: string }> };
};

async function listToolsFor(type: string): Promise<ListedTool[]> {
  const id = `agt_compact_${type}`;
  await ctx.pool.query(
    `INSERT INTO agents (id, name, type, status, cwd, full_access)
     VALUES ($1, $2, $3, 'running', '/tmp', false)`,
    [id, `compact-${type}`, type]
  );
  const response = await ctx.app.inject({
    method: "POST",
    url: `/api/mcp/${id}`,
    headers: {
      authorization: `Bearer ${ctx.auth.createAgentMcpToken(authToken, id)}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
  expect(response.statusCode).toBe(200);
  const data = response.body
    .split("\n")
    .find((line) => line.startsWith("data: "));
  const message = JSON.parse(data ? data.slice(6) : response.body);
  return message.result.tools;
}

describe("MCP tools/list by engine", () => {
  it("serves Antigravity the compact listing", async () => {
    const tools = await listToolsFor("antigravity");
    const post = tools.find((t) => t.name === "post")!;
    expect(post.description).toBe(COMPACT_TOOL_DESCRIPTIONS.post);
    expect(post.inputSchema.properties?.placement?.description).toBeUndefined();
  });

  it("serves Claude the full listing", async () => {
    const tools = await listToolsFor("claude");
    const post = tools.find((t) => t.name === "post")!;
    expect(post.description).toContain("agentHome");
    expect(post.inputSchema.properties?.placement?.description).toBeTruthy();
  });
});
