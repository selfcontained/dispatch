import "./setup-runner-identity.js";
import { describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAgentLaunchTools } from "../src/shared/mcp/agent-launch-tools.js";

// Exercise the tool adapter without starting an MCP transport or an agent.
describe("MCP runner launch tools", () => {
  it("registers discovery independently and forwards the runner field", async () => {
    const server = new McpServer({ name: "test", version: "1" });
    const register = vi.spyOn(server, "registerTool");
    const launchAgent = vi.fn(async () => ({ agentId: "new", name: "Child" }));
    const listLaunchRunners = vi.fn(async () => [
      { id: "local", status: "online" },
    ]);
    registerAgentLaunchTools(
      server,
      new Set(["launch_agent", "list_runners"]),
      {
        agentId: "parent",
        launchAgent,
        listLaunchRunners,
      }
    );
    const launch = register.mock.calls.find(
      ([name]) => name === "launch_agent"
    )!;
    expect(launch[1].inputSchema).toHaveProperty("runner");
    await (launch[2] as any)({
      name: "Child",
      prompt: "work",
      runner: "local",
    });
    expect(launchAgent).toHaveBeenCalledWith("parent", {
      name: "Child",
      prompt: "work",
      runner: "local",
    });
    const discovery = register.mock.calls.find(
      ([name]) => name === "list_runners"
    )!;
    expect(await (discovery[2] as any)({})).toMatchObject({
      content: [{ text: '[{"id":"local","status":"online"}]' }],
    });
    await server.close();
  });

  it("registers list_projects and forwards projectId", async () => {
    const server = new McpServer({ name: "test", version: "1" });
    const register = vi.spyOn(server, "registerTool");
    const launchAgent = vi.fn(async () => ({ agentId: "new", name: "Child" }));
    const listLaunchProjects = vi.fn(async () => [
      { id: "proj", name: "Repo", repository: "https://x/r", folder: null },
    ]);
    registerAgentLaunchTools(
      server,
      new Set(["launch_agent", "list_projects"]),
      { agentId: "parent", launchAgent, listLaunchProjects }
    );
    const launch = register.mock.calls.find(
      ([name]) => name === "launch_agent"
    )!;
    expect(launch[1].inputSchema).toHaveProperty("projectId");
    await (launch[2] as any)({
      name: "Child",
      prompt: "work",
      projectId: "proj",
    });
    expect(launchAgent).toHaveBeenCalledWith("parent", {
      name: "Child",
      prompt: "work",
      projectId: "proj",
    });
    const listing = register.mock.calls.find(
      ([name]) => name === "list_projects"
    )!;
    expect(await (listing[2] as any)({})).toMatchObject({
      content: [
        {
          text: '[{"id":"proj","name":"Repo","repository":"https://x/r","folder":null}]',
        },
      ],
    });
    await server.close();
  });
});
