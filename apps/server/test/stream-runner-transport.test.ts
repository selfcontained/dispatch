import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { StreamManager } from "../src/stream-manager.js";
import { registerAgentStreamingRoutes } from "../src/routes/agents/streaming-routes.js";
import { runnerDirectory } from "../src/runners/directory.js";
import { placementForRunner } from "../src/runners/placement.js";
import { runnerIdFromWire } from "@dispatch/runner-protocol/contract";
afterEach(() => vi.unstubAllGlobals());
function unforwardedPeer() {
  return runnerDirectory({
    remote: {
      available: () => true,
      runnerDescriptions: () => [
        {
          runnerId: runnerIdFromWire("peer"),
          displayName: "Peer",
          builtIn: true,
          protocol: 1,
          build: { version: "1" },
          engines: [],
          capabilities: { browserScreencast: true, ideOpen: true },
        },
      ],
    } as never,
  });
}
it("refuses a peer's unsupported screencast advertisement before invoking the controller stream", async () => {
  const directory = unforwardedPeer();
  const agent = { id: "agt_peer", placement: placementForRunner("peer") };
  const runner = directory.for(agent.placement);
  expect(runner.describe().builtIn).toBe(false);
  expect(runner.describe().capabilities.browserScreencast).toBe(false);
  expect(runner.describe().capabilities.ideOpen).toBe(false);
  expect(runner.screencastEndpoint(9222)).toBeUndefined();
  const startStream = vi.fn();
  const app = Fastify();
  try {
    await registerAgentStreamingRoutes(app, {
      agentManager: {
        getAgent: async () => agent,
        checkoutReadRunners: () => directory,
      },
      startStream,
    } as never);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/agents/agt_peer/stream",
      payload: { type: "playwright", port: 9222 },
    });
    expect(response.statusCode).toBe(409);
    expect(startStream).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
it("never falls back to controller loopback when the owning transport has no endpoint", async () => {
  const directory = unforwardedPeer();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const resolve = vi.fn(async (agentId: string, port: number) => {
    expect(agentId).toBe("agt_peer");
    return directory.for(placementForRunner("peer")).screencastEndpoint(port);
  });
  const manager = new StreamManager(() => {}, undefined, resolve);
  await expect(manager.startStream("agt_peer", 9222)).rejects.toThrow(
    "cannot forward"
  );
  expect(resolve).toHaveBeenCalledWith("agt_peer", 9222);
  expect(fetch).not.toHaveBeenCalled();
});
it("discovers only the endpoint supplied for the owning agent", async () => {
  const fetch = vi.fn(async () => ({ ok: false, status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const manager = new StreamManager(
    () => {},
    undefined,
    async (agentId) =>
      agentId === "agt_owned" ? "http://127.0.0.1:9333" : undefined
  );
  await expect(manager.startStream("agt_other", 9222)).rejects.toThrow(
    "cannot forward"
  );
  await expect(manager.startStream("agt_owned", 9222)).rejects.toThrow("503");
  expect(fetch).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:9333/json");
});
