import { Duplex } from "node:stream";
import { describe, it, vi, expect } from "vitest";
import { RemoteRunnerService } from "../src/runners/enrolled/service.js";
describe("a runner's health reports", () => {
  it("serves the latest sample and stores at most one a second", async () => {
    const service = new RemoteRunnerService();
    const recordHealth = vi.fn(async () => {});
    const registration = {
      id: "rnr_one",
      name: "one",
      enrolled: true,
    };
    Object.assign(service as any, {
      enrollment: {
        registry: {
          recordHealth,
          seen: async () => {},
          list: async () => [registration],
        },
      },
    });
    let samples = 0;
    const socket = Object.assign(
      new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          done();
          const { id, op } = JSON.parse(String(chunk));
          const value =
            op === "runner.describe"
              ? {
                  runnerId: registration.id,
                  displayName: "Fixture",
                  build: { version: "1" },
                  protocol: 1,
                  engines: [],
                  capabilities: {},
                }
              : op === "engine.list"
                ? { entries: [] }
                : {
                    version: "1.2.3",
                    sessions: ++samples,
                    working: 0,
                    cpuPercent: null,
                    memoryUsed: 1,
                    memoryTotal: 2,
                  };
          queueMicrotask(() =>
            socket.push(JSON.stringify({ id, ok: true, value }) + "\n")
          );
        },
      }),
      { setKeepAlive() {} }
    );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      (service as any).attachPeer(socket, {
        mode: "full",
        key: registration.id,
        registrationId: registration.id,
        approved: () => true,
        allows: () => true,
      });
      await vi.waitFor(() => expect(recordHealth).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(30000);
      await vi.waitFor(async () =>
        expect((await service.list())[0]?.health?.sessions).toBe(2)
      );
    } finally {
      vi.useRealTimers();
      socket.destroy();
    }
    expect(recordHealth).toHaveBeenCalledOnce();
    socket.destroy();
  });
});
