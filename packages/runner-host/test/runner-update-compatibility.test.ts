import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import * as old7 from "../../runner-protocol/test/fixtures/update-compatibility/contract-7/update.js";
import * as old8 from "../../runner-protocol/test/fixtures/update-compatibility/contract-8/update.js";
import { RunnerUpdateCoordinator } from "../src/agents/remote/update-coordinator.js";
import type { RunnerUpdateEvent } from "../src/runners/enrolled/service.js";

for (const [contract, variant] of [
  [7, ""],
  [8, ""],
  [7, "retained-v1/"],
  [8, "retained-v1/"],
] as const) {
  it(`replays the recorded ${variant}contract-${contract} runner through current coordination to updated/reconnected`, async () => {
    const tape = JSON.parse(
      readFileSync(
        new URL(
          `../../runner-protocol/test/fixtures/update-compatibility/${variant}contract-${contract}/conversation.json`,
          import.meta.url
        ),
        "utf8"
      )
    );
    const decoder = contract === 7 ? old7 : old8;
    const decode = (index: number, frame: unknown) => {
      expect(decoder.parseUpdateServiceFrame(frame)).toEqual({
        ...tape.service[index],
        ...(index === 1 && { retainSessions: true }),
        attemptId: attempt,
      });
    };
    let epoch = 1;
    let updateRequired = contract === 7;
    let advert = {
      protocol: 1,
      os: "linux",
      arch: "x64",
      version: tape.runner[0].installed.version,
      revision: tape.runner[0].installed.revision,
      installedSha256: tape.runner[0].installed.sha256,
      handoff: { reads: [1, 2], writes: 2 },
    };
    let receive!: (event: RunnerUpdateEvent) => void;
    let connected!: () => void;
    let attempt = "";
    const sent: string[] = [];
    const status = (index: number) =>
      receive({
        runnerId: "old",
        epoch,
        status: { ...tape.runner[index], attemptId: attempt },
      });
    const coordinator = new RunnerUpdateCoordinator({
      build: {
        version: tape.service[0].target.version,
        revision: tape.service[0].target.revision,
      },
      now: () => 1_800_000_000_000,
      store: { read: async () => [], write: async () => {} },
      service: {
        connectedRunnerIds: () => ["old"],
        isRegistered: () => true,
        automaticUpdates: () => false,
        updateIdle: async () => true,
        connectionEpoch: () => epoch,
        selfUpdate: () => ({ advert, epoch, updateRequired }),
        onConnectionChange: (fn: () => void) => {
          connected = fn;
          return () => {};
        },
        onUpdateStatus: (fn: typeof receive) => {
          receive = fn;
          return () => {};
        },
        offerUpdate: (
          _id: string,
          id: string,
          target: unknown,
          retry: boolean
        ) => {
          attempt = id;
          expect({ ...tape.service[0], attemptId: id }).toMatchObject({
            target,
            retry,
          });
          decode(0, { type: "update_offer", attemptId: id, target, retry });
          sent.push("offer");
          status(0);
          status(1);
        },
        fenceUpdate: (
          _id: string,
          _attempt: string,
          retainSessions: boolean
        ) => {
          expect(retainSessions).toBe(true);
          decode(1, {
            type: "update_fence",
            attemptId: attempt,
            retainSessions,
          });
          sent.push("fence");
          status(2);
        },
        activateUpdate: () => {
          decode(2, { type: "update_activate", attemptId: attempt });
          sent.push("activate");
          epoch++;
          advert = {
            ...advert,
            version: tape.runner[3].installed.version,
            revision: tape.runner[3].installed.revision,
            installedSha256: tape.runner[3].installed.sha256,
            pendingAttemptId: attempt,
          } as typeof advert;
          updateRequired = false;
          connected();
          status(3);
        },
        confirmUpdate: () => {
          decode(3, { ...tape.service[3], attemptId: attempt });
          sent.push("confirm");
          status(4);
        },
      } as never,
      agents: {
        isRunnerSessionAttached: () => true,
        attachRunnerSession: async () => {},
        settleRunnerHostRecycling: async () => {},
        onRunnerResumeEnded: () => () => {},
        runnerHostRecycleProgress: () => null,
        setRunnerDrainReceipt() {},
        startRunnerHostRecycling() {},
        stopRunnerHostRecycling() {},
      } as never,
      holds: {
        load: async () => {},
        current: () => undefined,
        begin: async () => ({
          beganAt: new Date(1_800_000_000_000).toISOString(),
        }),
        release: async () => {},
        setStopPhase() {},
      } as never,
      artifacts: () =>
        ({
          updateEnabled: true,
          getUpdate: async () => ({ manifest: tape.manifest }),
        }) as never,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    try {
      await coordinator.load();
      await coordinator.start();
      if (contract === 8) await coordinator.request("old", "update");
      // Drain finite in-process promise work; no timers, processes or sleeps.
      for (
        let turn = 0;
        turn < 1000 && coordinator.view("old")?.result?.state !== "updated";
        turn++
      ) {
        await Promise.resolve();
        if (turn % 50 === 0) await coordinator.tick();
      }
      expect(coordinator.view("old")?.result?.state).toBe("updated");
      expect(sent).toEqual(
        expect.arrayContaining(["offer", "fence", "activate", "confirm"])
      );
      expect(epoch).toBe(2);
      expect(updateRequired).toBe(false);
    } finally {
      coordinator.close();
    }
  });
}

it("requires a fresh idle sample from the same connection before recovery activation", async () => {
  const { RemoteRunnerService } =
    await import("../src/runners/enrolled/service.js");
  const service = new RemoteRunnerService();
  const epoch = vi.spyOn(service, "connectionEpoch").mockReturnValue(1);
  const health = vi
    .spyOn(service, "call")
    .mockResolvedValue({ working: 1 } as never);
  expect(await service.updateIdle("old", 1)).toBe(false);
  health.mockResolvedValue({ working: 0 } as never);
  expect(await service.updateIdle("old", 1)).toBe(true);
  epoch.mockReturnValueOnce(1).mockReturnValueOnce(2);
  expect(await service.updateIdle("old", 1)).toBe(false);
  health.mockRejectedValue(new Error("connection lost"));
  expect(await service.updateIdle("old", 1)).toBe(false);
  service.close();
});
