import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { getBearerToken } from "../src/server/http-helpers.js";
import { createInProcessUpcallLane as upcallLane } from "@dispatch/runner-host/testing";
import { agentMcpUpcall } from "../src/routes/agent-mcp-upcall.js";
import { registerMcpFixture } from "./helpers/mcp-fixture.js";
import type { McpRouteDeps } from "../src/routes/mcp.js";
import {
  createAgentMcpToken,
  createJobMcpToken,
  validateAgentMcpToken,
  validateJobMcpToken,
} from "../src/auth.js";
import { placementForRunner } from "./helpers/runner-host-public.js";

vi.mock("../src/server/mcp-checkout.js", () => ({
  mcpCheckoutRoots: async () => ({ checkoutRoot: null, repositoryRoot: null }),
  discoverRepoTools: async () => [],
}));
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});
const secret = "test-server-secret";
const agentId = "agt_upcall";
const runId = "11111111-1111-1111-1111-111111111111";
const own = createAgentMcpToken(secret, agentId);
function dependencies() {
  const agent = {
    id: agentId,
    cwd: "/repo",
    placement: placementForRunner("local"),
    type: "claude",
    role: "agent",
    persona: null,
    parentAgentId: null,
    baseBranch: "main",
  };
  const deps = {
    config: { authToken: secret },
    validateAgentMcpToken,
    validateJobMcpToken,
    pool: { query: async () => ({ rows: [] }) },
    agentManager: {
      checkoutReadRunners: () => ({}),
      getAgent: vi.fn(async () => agent),
      permitsRunnerAgentMcp: vi.fn(() => true),
    },
    jobService: {
      getActiveRunForAgent: vi.fn(
        async (): Promise<{ id: string } | null> => null
      ),
    },
    loginLinkStore: { issue: () => "login" },
    mcpRenameSession: vi.fn(async (id: string, name: string) => ({ id, name })),
    mcpListAgentsForAgent: async () => [],
    publishUiEvent: () => {},
    publishBrainChanged: () => {},
    chat: {},
  };
  return { deps: deps as unknown as McpRouteDeps, mocks: deps };
}
const rpc = (method: string, params?: unknown) => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  ...(params ? { params } : {}),
});
function result(body: string) {
  const line = body.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(line ? line.slice(6) : body);
}
for (const lane of ["local", "remote"] as const)
  describe(`${lane} agent.mcp authorization and parity`, () => {
    async function fixture() {
      const { deps, mocks } = dependencies();
      const link = await upcallLane(lane, agentMcpUpcall(deps, "local"));
      closers.push(link.close);
      const up = (body: unknown, token = own, path = `/mcp/${agentId}`) =>
        link.request({
          path,
          authorization: `Bearer ${token}`,
          body: JSON.stringify(body),
          contentType: "application/json",
          accept: "application/json, text/event-stream",
        });
      return { deps, mocks, up, link };
    }
    it.each(["agent", "job"] as const)(
      "uses identical %s tool listings and results over HTTP and upcalls",
      async (scope) => {
        const { deps, up, mocks } = await fixture();
        const token =
          scope === "job" ? createJobMcpToken(secret, runId, agentId) : own;
        const path =
          scope === "job" ? `/mcp/jobs/${runId}/${agentId}` : `/mcp/${agentId}`;
        if (scope === "job")
          mocks.jobService.getActiveRunForAgent.mockResolvedValue({
            id: runId,
          });
        const app = Fastify();
        await registerMcpFixture(app, deps);
        closers.push(() => app.close());
        const origin = await app.listen({ host: "127.0.0.1", port: 0 });
        for (const body of [
          rpc("tools/list"),
          rpc("tools/call", {
            name: "rename_session",
            arguments: { name: "Same agent" },
          }),
        ]) {
          const http = await fetch(`${origin}${path}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              connection: "close",
            },
            body: JSON.stringify(body),
          });
          const httpBody = await http.text();
          const tunneled = await up(body, token, path);
          expect(http.status, httpBody).toBe(200);
          expect(tunneled.head.status).toBe(http.status);
          expect(result(tunneled.body)).toEqual(result(httpBody));
        }
        expect(mocks.mcpRenameSession).toHaveBeenCalledTimes(2);
      }
    );
    it.each(["Basic secret", "bearer secret", "Bearer ", "garbage", ""])(
      "rejects malformed authorization identically: %s",
      async (authorization) => {
        const { deps, link } = await fixture();
        const app = Fastify();
        await registerMcpFixture(app, deps);
        closers.push(() => app.close());
        const body = rpc("tools/list");
        const http = await app.inject({
          method: "POST",
          url: `/mcp/${agentId}`,
          headers: { authorization },
          payload: body,
        });
        expect(http.statusCode).toBe(401);
        await expect(
          link.request({
            path: `/mcp/${agentId}`,
            authorization,
            body: JSON.stringify(body),
            contentType: "application/json",
          })
        ).rejects.toMatchObject({ code: "unauthenticated" });
      }
    );
    it("lets already-started tool work settle after the carrier closes", async () => {
      const { up, mocks, link } = await fixture();
      let start!: () => void, finish!: () => void, completed!: () => void;
      const started = new Promise<void>((resolve) => {
        start = resolve;
      });
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const settled = new Promise<void>((resolve) => {
        completed = resolve;
      });
      mocks.mcpRenameSession.mockImplementation(async (id, name) => {
        start();
        await held;
        completed();
        return { id, name };
      });
      const pending = up(
        rpc("tools/call", {
          name: "rename_session",
          arguments: { name: "Settles" },
        })
      );
      const lost = expect(pending).rejects.toMatchObject({
        delivery: "outcome_unknown",
      });
      await started;
      link.connection.close();
      await lost;
      finish();
      await settled;
      expect(mocks.mcpRenameSession).toHaveBeenCalledTimes(1);
    });
    for (const [name, token, status] of [
      ["missing", "", 401],
      ["wrong", "bad", 403],
      ["admin", secret, 403],
      ["another agent", createAgentMcpToken(secret, "agt_other"), 403],
      [
        "job token on agent route",
        createJobMcpToken(secret, runId, agentId),
        403,
      ],
    ] as const)
      it(`rejects ${name} credentials`, async () => {
        const { up, mocks } = await fixture();
        await expect(up(rpc("tools/list"), token)).rejects.toMatchObject({
          code: status === 401 ? "unauthenticated" : "forbidden",
          delivery: "failed",
        });
        expect(mocks.agentManager.getAgent).not.toHaveBeenCalled();
      });
    it("rejects another runner's agent", async () => {
      const { up, mocks } = await fixture();
      mocks.agentManager.getAgent.mockResolvedValue({
        ...(await mocks.agentManager.getAgent()),
        placement: placementForRunner("other-runner"),
      });
      await expect(up(rpc("tools/list"))).rejects.toMatchObject({
        code: "forbidden",
      });
    });
    it("rejects inactive registrations", async () => {
      const { up, mocks } = await fixture();
      mocks.agentManager.permitsRunnerAgentMcp.mockReturnValue(false);
      await expect(up(rpc("tools/list"))).rejects.toMatchObject({
        code: "forbidden",
      });
    });
    it("rejects a token for another job run and a mismatched active run", async () => {
      const { up, mocks } = await fixture();
      const path = `/mcp/jobs/${runId}/${agentId}`;
      await expect(
        up(
          rpc("tools/list"),
          createJobMcpToken(
            secret,
            "22222222-2222-2222-2222-222222222222",
            agentId
          ),
          path
        )
      ).rejects.toMatchObject({ code: "forbidden" });
      mocks.jobService.getActiveRunForAgent.mockResolvedValue({
        id: "different-run",
      });
      await expect(
        up(rpc("tools/list"), createJobMcpToken(secret, runId, agentId), path)
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(up(rpc("tools/list"))).rejects.toMatchObject({
        code: "forbidden",
      });
    });
  });
