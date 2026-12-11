import { agentForClient } from "../src/server/agent-client-view.js";
import { EventEmitter } from "node:events";

import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerAgentEventRoutes } from "../src/routes/agents/events-routes.js";
import { UiEventBroker } from "../src/server/ui-events.js";
import { controllerPlacement } from "./helpers/runner-host-public.js";

type EventHandler = (request: any, reply: any) => Promise<void>;

function createRouteHarness(listAgents: () => Promise<any[]>) {
  const get = vi.fn();
  const app = { get, post: vi.fn() } as unknown as FastifyInstance;
  const broker = new UiEventBroker();
  const sendUiSnapshot = vi.fn((stream, agents) =>
    broker.sendSnapshot(stream, agents)
  );

  return registerAgentEventRoutes(app, {
    agentManager: { listAgents },
    appLog: { warn: vi.fn() },
    subscribeUiEvents: (stream) =>
      broker.subscribe(stream, null, { snapshotPending: true }),
    sendUiSnapshot,
    projectAgentForClient: (agent) => agentForClient(agent),
  } as any).then(() => ({
    broker,
    sendUiSnapshot,
    handler: get.mock.calls[0][1] as EventHandler,
  }));
}

function createRequest() {
  const raw = new EventEmitter() as EventEmitter & { destroyed: boolean };
  raw.destroyed = false;
  return { raw };
}

function createReply() {
  const raw = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(),
    write: vi.fn(),
    end: vi.fn(),
  });
  return { raw, hijack: vi.fn() };
}

afterEach(() => vi.useRealTimers());

describe("GET /api/v1/events", () => {
  it("sends an observable heartbeat even when there are no UI events", async () => {
    vi.useFakeTimers();
    const harness = await createRouteHarness(async () => []);
    const request = createRequest();
    const reply = createReply();
    await harness.handler(request, reply);
    reply.raw.write.mockClear();
    vi.advanceTimersByTime(20_000);
    expect(reply.raw.write).toHaveBeenCalledWith(
      'data: {"type":"heartbeat"}\n\n'
    );
    request.raw.emit("close");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("omits private persona metadata from snapshots and upserts without mutating the launch record", async () => {
    vi.useFakeTimers();
    const context = "PRIVATE_CONTEXT_SENTINEL".repeat(4000);
    const agent = {
      id: "reviewer",
      placement: controllerPlacement(),
      agentArgs: [
        "--dispatch-persona-context",
        context,
        "--dangerously-skip-permissions",
      ],
    } as any;
    const harness = await createRouteHarness(async () => [agent]);
    const request = createRequest();
    const reply = createReply();
    try {
      await harness.handler(request, reply);
      harness.broker.publish({
        type: "agent.upsert",
        agent: agentForClient(agent),
      });
      const wire = reply.raw.write.mock.calls
        .map(([chunk]) => String(chunk))
        .join("");
      expect(wire).toContain("agent.upsert");
      expect(wire).toContain("--dangerously-skip-permissions");
      expect(wire).not.toContain("PRIVATE_CONTEXT_SENTINEL");
      expect(wire).not.toContain("--dispatch-persona-context");
      expect(agent.agentArgs[1]).toBe(context);
    } finally {
      request.raw.emit("close");
    }
  });

  it("sends the initial snapshot before runner changes received while it loads", async () => {
    vi.useFakeTimers();
    const loading = Promise.withResolvers<never[]>();
    const harness = await createRouteHarness(() => loading.promise);
    const request = createRequest();
    const reply = createReply();
    try {
      const response = harness.handler(request, reply);
      harness.broker.publish({ type: "runners.changed" });
      harness.broker.publish({ type: "job.changed" });
      expect(reply.raw.write).not.toHaveBeenCalled();
      loading.resolve([]);
      await response;
      const chunks = reply.raw.write.mock.calls.map(([chunk]) => String(chunk));
      expect(chunks[0]).toContain('"type":"snapshot"');
      expect(chunks[1]).toContain('"type":"runners.changed"');
      expect(chunks[2]).toContain('"type":"job.changed"');
      const ids = chunks.map((chunk) => Number(/^id: (\d+)/.exec(chunk)?.[1]));
      expect(ids[0]).toBeLessThan(ids[1]);
      expect(ids[1]).toBeLessThan(ids[2]);
    } finally {
      request.raw.emit("close");
    }
  });

  it("closes a connection whose snapshot failed so the browser can reconcile on retry", async () => {
    vi.useFakeTimers();
    const harness = await createRouteHarness(async () => {
      throw new Error("database unavailable");
    });
    const reply = createReply();
    await harness.handler(createRequest(), reply);
    expect(reply.raw.end).toHaveBeenCalledOnce();
    expect(harness.broker.getMetrics().clients).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("removes a client that disconnects after its snapshot", async () => {
    vi.useFakeTimers();
    const harness = await createRouteHarness(async () => []);
    const request = createRequest();
    const reply = createReply();

    await harness.handler(request, reply);
    expect(harness.sendUiSnapshot).toHaveBeenCalledOnce();
    expect(harness.broker.getMetrics().clients).toBe(1);

    request.raw.destroyed = true;
    request.raw.emit("close");

    expect(harness.broker.getMetrics().clients).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("removes a client that disconnects during snapshot loading", async () => {
    vi.useFakeTimers();
    let resolveAgents: (agents: any[]) => void;
    const agents = new Promise<any[]>((resolve) => {
      resolveAgents = resolve;
    });
    const harness = await createRouteHarness(() => agents);
    const request = createRequest();
    const reply = createReply();

    const response = harness.handler(request, reply);
    expect(harness.broker.getMetrics().clients).toBe(1);

    request.raw.destroyed = true;
    request.raw.emit("aborted");
    resolveAgents!([]);
    await response;

    expect(harness.sendUiSnapshot).not.toHaveBeenCalled();
    expect(harness.broker.getMetrics().clients).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
