import "./setup-runner-identity.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  type AgentLaunchToolsContext,
  registerAgentLaunchTools,
} from "../src/shared/mcp/agent-launch-tools.js";

type RegisteredCall = {
  name: string;
  config: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
};

function createMockServer() {
  const tools: RegisteredCall[] = [];
  return {
    registerTool: vi.fn(
      (
        name: string,
        config: Record<string, unknown>,
        handler: (args: Record<string, unknown>) => Promise<unknown>
      ) => {
        tools.push({ name, config, handler });
      }
    ),
    tools,
  };
}

const AGENT_ID = "agt_launch_test";

function baseContext(): AgentLaunchToolsContext {
  return {
    agentId: AGENT_ID,
    launchAgent: vi.fn(async () => ({
      agentId: "agt_child_123",
      name: "test-child",
    })),
  };
}

describe("registerAgentLaunchTools", () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    server = createMockServer();
  });

  describe("conditional registration", () => {
    it("registers launch_agent when allowed and context is complete", () => {
      registerAgentLaunchTools(
        server as never,
        new Set(["launch_agent"]),
        baseContext()
      );
      const names = server.tools.map((t) => t.name);
      expect(names).toEqual(["launch_agent"]);
    });

    it("registers nothing when allowed set is empty", () => {
      registerAgentLaunchTools(server as never, new Set(), baseContext());
      expect(server.tools).toHaveLength(0);
    });

    it("skips when launchAgent callback is missing", () => {
      const ctx = baseContext();
      delete (ctx as Record<string, unknown>).launchAgent;
      registerAgentLaunchTools(server as never, new Set(["launch_agent"]), ctx);
      expect(server.tools).toHaveLength(0);
    });
  });

  describe("launch_agent handler", () => {
    it("calls launchAgent with name and prompt", async () => {
      const ctx = baseContext();
      registerAgentLaunchTools(server as never, new Set(["launch_agent"]), ctx);

      const tool = server.tools.find((t) => t.name === "launch_agent")!;
      const result = await tool.handler({
        name: "test-child",
        prompt: "Do stuff",
      });

      expect(ctx.launchAgent).toHaveBeenCalledWith(AGENT_ID, {
        name: "test-child",
        prompt: "Do stuff",
      });
      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: 'Launched agent "test-child" (agt_child_123).',
          },
        ],
        structuredContent: { agentId: "agt_child_123", name: "test-child" },
      });
    });

    it("passes optional parameters through", async () => {
      const ctx = baseContext();
      registerAgentLaunchTools(server as never, new Set(["launch_agent"]), ctx);

      const tool = server.tools.find((t) => t.name === "launch_agent")!;
      const speedSchema = (
        tool.config.inputSchema as Record<string, { description?: string }>
      ).speed;
      expect(speedSchema?.description).toContain("standard");
      expect(speedSchema?.description).toContain("Rejected");

      await tool.handler({
        name: "isolated-worker",
        prompt: "Do stuff in isolation",
        type: "codex",
        useWorktree: true,
        createNewBranch: true,
        baseBranch: "main",
        fullAccess: false,
        model: "claude-fable-5",
        speed: "fast",
      });

      expect(ctx.launchAgent).toHaveBeenCalledWith(AGENT_ID, {
        name: "isolated-worker",
        prompt: "Do stuff in isolation",
        type: "codex",
        useWorktree: true,
        createNewBranch: true,
        baseBranch: "main",
        fullAccess: false,
        model: "claude-fable-5",
        speed: "fast",
      });
    });

    // The handler copies named keys only, so a key it forgets never reaches
    // launchAgent: a persona launch silently became a plain agent.
    it("passes the persona and briefing through without a diff option", async () => {
      const ctx = baseContext();
      registerAgentLaunchTools(server as never, new Set(["launch_agent"]), ctx);

      const tool = server.tools.find((t) => t.name === "launch_agent")!;
      expect(Object.keys(tool.config.inputSchema as object)).not.toContain(
        "includeDiff"
      );
      const result = (await tool.handler({
        includeDiff: true, // stale callers cannot enable automatic diff injection

        name: "reviewer",
        prompt: "Review the diff",
        persona: "code-review",
      })) as { content: Array<{ text: string }> };
      expect(result.content[0]?.text).toContain(
        "Dispatch will send you a new prompt"
      );
      expect(result.content[0]?.text).toContain("do not poll list_agents");
      expect(ctx.launchAgent).toHaveBeenCalledWith(AGENT_ID, {
        name: "reviewer",
        prompt: "Review the diff",
        persona: "code-review",
      });

      await tool.handler({
        name: "reviewer-2",
        prompt: "Again",
        persona: "security-review",
      });
      expect(ctx.launchAgent).toHaveBeenLastCalledWith(AGENT_ID, {
        name: "reviewer-2",
        prompt: "Again",
        persona: "security-review",
      });
    });

    // Worktree placement is an instance-wide, operator-owned setting. The tool
    // must not offer a per-call override, at either layer: the schema has no
    // such key (so the SDK's z.object strips it off the wire), and the handler
    // copies named keys only (so nothing survives even if the schema changes).
    it("does not attach review handoff instructions to task personas", async () => {
      const ctx = baseContext();
      (ctx.launchAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
        agentId: "builder",
        name: "Builder",
        personaType: "task",
      });
      registerAgentLaunchTools(server as never, new Set(["launch_agent"]), ctx);
      const tool = server.tools.find((t) => t.name === "launch_agent")!;
      const result = (await tool.handler({
        name: "Builder",
        prompt: "Build it",
        persona: "builder",
        child: false,
      })) as { content: Array<{ text: string }> };
      expect(result.content[0].text).not.toContain("review");
      expect(ctx.launchAgent).toHaveBeenCalledWith(AGENT_ID, {
        name: "Builder",
        prompt: "Build it",
        persona: "builder",
        child: false,
      });
      expect(Object.keys(tool.config.inputSchema as object)).not.toContain(
        "personaMode"
      );
    });

    it("does not declare a worktreeLocation input", () => {
      registerAgentLaunchTools(
        server as never,
        new Set(["launch_agent"]),
        baseContext()
      );

      const tool = server.tools.find((t) => t.name === "launch_agent")!;
      const inputSchema = tool.config.inputSchema as Record<string, unknown>;
      expect(Object.keys(inputSchema)).not.toContain("worktreeLocation");
    });

    it("drops a caller-supplied worktreeLocation", async () => {
      const ctx = baseContext();
      registerAgentLaunchTools(server as never, new Set(["launch_agent"]), ctx);

      const tool = server.tools.find((t) => t.name === "launch_agent")!;
      await tool.handler({
        name: "child",
        prompt: "work",
        useWorktree: true,
        worktreeLocation: "nested",
      });

      expect(ctx.launchAgent).toHaveBeenCalledWith(AGENT_ID, {
        name: "child",
        prompt: "work",
        useWorktree: true,
      });
    });

    it("returns tool error on failure", async () => {
      const ctx = baseContext();
      (ctx.launchAgent as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error("Agent type disabled")
      );
      registerAgentLaunchTools(server as never, new Set(["launch_agent"]), ctx);

      const tool = server.tools.find((t) => t.name === "launch_agent")!;
      const result = (await tool.handler({
        name: "child",
        prompt: "hello",
      })) as { isError: boolean };

      expect(result.isError).toBe(true);
    });
  });
});
