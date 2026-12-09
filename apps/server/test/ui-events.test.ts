import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";

import {
  MAX_PENDING_SNAPSHOT_EVENTS,
  UiEventBroker,
} from "../src/server/ui-events.js";

function createWritableStream() {
  const stream = new PassThrough();
  const chunks: string[] = [];
  stream.on("data", (chunk) => chunks.push(chunk.toString()));
  return { stream, chunks };
}

describe("UiEventBroker", () => {
  it("has no connected clients initially", () => {
    const broker = new UiEventBroker();
    expect(broker.hasConnectedClient()).toBe(false);
  });

  it("tracks connected clients after subscribe", () => {
    const broker = new UiEventBroker();
    const { stream } = createWritableStream();
    broker.subscribe(stream);
    expect(broker.hasConnectedClient()).toBe(true);
  });

  it("unsubscribe removes the client", () => {
    const broker = new UiEventBroker();
    const { stream } = createWritableStream();
    const unsub = broker.subscribe(stream);
    expect(broker.hasConnectedClient()).toBe(true);
    unsub();
    expect(broker.hasConnectedClient()).toBe(false);
  });

  it("publishes events to all subscribed clients", () => {
    const broker = new UiEventBroker();
    const c1 = createWritableStream();
    const c2 = createWritableStream();
    broker.subscribe(c1.stream);
    broker.subscribe(c2.stream);

    broker.publish({ type: "job.changed" });

    expect(c1.chunks).toHaveLength(1);
    expect(c2.chunks).toHaveLength(1);
    expect(c1.chunks[0]).toContain('"type":"job.changed"');
    expect(c2.chunks[0]).toContain('"type":"job.changed"');
  });

  it("formats events as SSE with id and data fields", () => {
    const broker = new UiEventBroker();
    const { stream, chunks } = createWritableStream();
    broker.subscribe(stream);

    broker.publish({ type: "template.changed" });

    const message = chunks[0];
    expect(message).toMatch(/^id: \d+\n/);
    expect(message).toContain("data: ");
    expect(message).toMatch(/\n\n$/);
  });

  it("increments the event id across publishes", () => {
    const broker = new UiEventBroker();
    const { stream, chunks } = createWritableStream();
    broker.subscribe(stream);

    broker.publish({ type: "job.changed" });
    broker.publish({ type: "template.changed" });

    const id1 = chunks[0].match(/^id: (\d+)/)?.[1];
    const id2 = chunks[1].match(/^id: (\d+)/)?.[1];
    expect(Number(id2)).toBeGreaterThan(Number(id1));
  });

  it("does not send to unsubscribed clients", () => {
    const broker = new UiEventBroker();
    const { stream, chunks } = createWritableStream();
    const unsub = broker.subscribe(stream);
    unsub();

    broker.publish({ type: "job.changed" });

    expect(chunks).toHaveLength(0);
  });

  it("removes clients that throw on write", () => {
    const broker = new UiEventBroker();
    const badStream = {
      write: vi.fn().mockImplementation(() => {
        throw new Error("broken pipe");
      }),
    } as unknown as NodeJS.WritableStream;
    const good = createWritableStream();

    broker.subscribe(badStream);
    broker.subscribe(good.stream);

    broker.publish({ type: "job.changed" });

    expect(good.chunks).toHaveLength(1);
    expect(broker.hasConnectedClient()).toBe(true);

    broker.publish({ type: "template.changed" });
    expect(good.chunks).toHaveLength(2);
  });

  it("removes destroyed clients before publishing", () => {
    const broker = new UiEventBroker();
    const destroyed = {
      destroyed: true,
      write: vi.fn(),
    };
    const good = createWritableStream();
    broker.subscribe(destroyed as unknown as NodeJS.WritableStream);
    broker.subscribe(good.stream);

    broker.publish({ type: "job.changed" });

    expect(destroyed.write).not.toHaveBeenCalled();
    expect(good.chunks).toHaveLength(1);
    expect(broker.getMetrics().clients).toBe(1);
  });

  it("sendSnapshot writes only to the target stream", () => {
    const broker = new UiEventBroker();
    const c1 = createWritableStream();
    const c2 = createWritableStream();
    broker.subscribe(c1.stream);
    broker.subscribe(c2.stream);

    broker.sendSnapshot(c1.stream, []);

    expect(c1.chunks).toHaveLength(1);
    expect(c1.chunks[0]).toContain('"type":"snapshot"');
    expect(c2.chunks).toHaveLength(0);
  });

  it("sendSnapshot includes agents in the payload", () => {
    const broker = new UiEventBroker();
    const { stream, chunks } = createWritableStream();
    broker.subscribe(stream);

    const fakeAgent = { id: "agt_test123", name: "test" } as any;
    broker.sendSnapshot(stream, [fakeAgent]);

    const data = chunks[0].split("data: ")[1].replace(/\n\n$/, "");
    const parsed = JSON.parse(data);
    expect(parsed.type).toBe("snapshot");
    expect(parsed.agents).toHaveLength(1);
    expect(parsed.agents[0].id).toBe("agt_test123");
  });

  it("ends and removes a pending-snapshot client on the 1001st buffered event without flushing afterwards", () => {
    const broker = new UiEventBroker();
    const pending = createWritableStream();
    const endSpy = vi.spyOn(pending.stream, "end");
    broker.subscribe(pending.stream, "sess-overflow", {
      snapshotPending: true,
    });

    for (let i = 0; i < MAX_PENDING_SNAPSHOT_EVENTS; i += 1) {
      broker.publish({ type: "job.changed" });
    }
    expect(broker.hasConnectedClient()).toBe(true);
    expect(broker.getMetrics().clients).toBe(1);
    expect(endSpy).not.toHaveBeenCalled();
    expect(pending.stream.writableEnded).toBe(false);
    expect(pending.chunks).toHaveLength(0);

    broker.publish({ type: "template.changed" });

    expect(endSpy).toHaveBeenCalledOnce();
    expect(pending.stream.writableEnded).toBe(true);
    expect(broker.hasConnectedClient()).toBe(false);
    expect(broker.getMetrics().clients).toBe(0);
    expect(pending.chunks).toHaveLength(0);

    broker.sendSnapshot(pending.stream, []);
    broker.publish({ type: "runners.changed" });
    expect(pending.chunks).toHaveLength(0);
  });

  it("does not count buffered events as written while a live client still counts", () => {
    const broker = new UiEventBroker();
    const pending = createWritableStream();
    const live = createWritableStream();
    broker.subscribe(pending.stream, "sess-pending", { snapshotPending: true });
    broker.subscribe(live.stream, "sess-live");

    expect(
      broker.publishToSessions({ type: "job.changed" }, ["sess-pending"])
    ).toBe(0);
    expect(pending.chunks).toHaveLength(0);

    expect(
      broker.publishToSessions({ type: "template.changed" }, [
        "sess-pending",
        "sess-live",
      ])
    ).toBe(1);
    expect(live.chunks).toHaveLength(1);
    expect(live.chunks[0]).toContain('"type":"template.changed"');
    expect(pending.chunks).toHaveLength(0);

    broker.sendSnapshot(pending.stream, []);
    expect(pending.chunks).toHaveLength(3);
    expect(pending.chunks[0]).toContain('"type":"snapshot"');
    expect(pending.chunks[1]).toContain('"type":"job.changed"');
    expect(pending.chunks[2]).toContain('"type":"template.changed"');

    expect(
      broker.publishToSessions({ type: "runners.changed" }, ["sess-pending"])
    ).toBe(1);
  });
});
