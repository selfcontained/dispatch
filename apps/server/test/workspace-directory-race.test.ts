import Fastify from "fastify";
import { expect, test, vi } from "vitest";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import { registerAgentWorkspaceRoutes } from "../src/routes/agents/workspace-routes.js";
import { readAgentView } from "./helpers/checkout-reads.js";
test("directory route rejects a runner's outside-symlink observation without disclosing names", async () => {
  const app = Fastify();
  const call = vi.fn(async () => {
    throw new RunnerCallError({
      code: "forbidden",
      message: "Workspace entry is outside the selected directory",
      details: { source: "workspace", status: 403 },
    });
  });
  const agent = {
    id: "test",
    cwd: "/workspace",
    workspacePath: null,
    worktreePath: null,
  };
  try {
    await registerAgentWorkspaceRoutes(app, {
      agentManager: {
        getAgent: async () => agent,
        viewCheckout: (row, view) =>
          readAgentView(row, view, { child: () => ({ call }) as never }),
      } as never,
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/agents/test/workspace?workspace=%2Fworkspace&path=folder",
    });
    expect(response.statusCode).toBe(403);
    expect(response.body).not.toContain("private-outside-name");
    expect(call).toHaveBeenCalledWith(
      "checkout.list",
      expect.objectContaining({ path: "folder" }),
      expect.anything()
    );
  } finally {
    await app.close();
  }
});
