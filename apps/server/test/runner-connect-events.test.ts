import Fastify from "fastify";
import { Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { registerRunnerConnectBootstrap } from "../src/routes/runners.js";
import { UiEventBroker } from "../src/server/ui-events.js";

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.useRealTimers();
});

function fixture(notifyCreated = true) {
  const app = Fastify();
  apps.push(app);
  const broker = new UiEventBroker();
  const events: string[] = [];
  broker.subscribe(
    new Writable({
      write(chunk, _encoding, done) {
        events.push(String(chunk));
        done();
      },
    })
  );
  const changed = () => broker.publish({ type: "runners.changed" });
  const createConnectRequest = vi.fn(async () => ({
    id: "req_fixture",
    code: "123456",
    approveUrl: "https://dispatch.test",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }));
  registerRunnerConnectBootstrap(app, {
    runners: {
      createConnectRequest,
      pollConnectRequest: async () => ({ status: "pending" }),
    },
    created: notifyCreated ? changed : undefined,
    expired: changed,
  });
  return { app, events, createConnectRequest };
}

it.each(["/api/runners", "/api/v1/runners"])(
  "publishes creation and expiry through the shared broker on %s",
  async (base) => {
    const { app, events } = fixture();
    await app.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${base}/connect`,
          payload: { publicKey: "key" },
        })
      ).statusCode
    ).toBe(201);
    expect(events).toHaveLength(1);
    expect(events[0]).toContain('"type":"runners.changed"');
    await vi.advanceTimersByTimeAsync(60_001);
    expect(events).toHaveLength(2);
  }
);

it("leaves API creation to the existing mutation hook, but still notifies expiry", async () => {
  const { app, events } = fixture(false);
  await app.ready();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await app.inject({
    method: "POST",
    url: "/api/v1/runners/connect",
    payload: { publicKey: "key" },
  });
  expect(events).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(60_001);
  expect(events).toHaveLength(1);
});

it("does not publish failed requests and cancels expiry when the listener closes", async () => {
  const { app, events, createConnectRequest } = fixture();
  await app.ready();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  createConnectRequest.mockRejectedValueOnce(new Error("rejected"));
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/runners/connect",
        payload: { publicKey: "key" },
      })
    ).statusCode
  ).toBe(500);
  expect(events).toHaveLength(0);
  await app.inject({
    method: "POST",
    url: "/api/v1/runners/connect",
    payload: { publicKey: "key" },
  });
  expect(events).toHaveLength(1);
  await app.close();
  await vi.advanceTimersByTimeAsync(60_001);
  expect(events).toHaveLength(1);
});
