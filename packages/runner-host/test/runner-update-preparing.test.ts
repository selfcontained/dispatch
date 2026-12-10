import { afterEach, expect, it, vi } from "vitest";
import { RunnerUpdateCoordinator } from "../src/agents/remote/update-coordinator.js";

const BUILD = { version: "2.0.0", revision: "b".repeat(40) };
const MANIFEST = { version: BUILD.version, sha256: "c".repeat(64) };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const open: RunnerUpdateCoordinator[] = [];
afterEach(() => {
  for (const coordinator of open.splice(0)) coordinator.close();
});

/** One online runner on 1.0.0 that can update itself to BUILD. */
function harness(
  prepareUpdate: (arch: string) => Promise<unknown>,
  /** What the artifact source and connection report; tests change it. */
  live: {
    getUpdate?: () => Promise<unknown>;
    unavailable?: boolean;
    online?: boolean;
  } = {}
) {
  const offers: string[] = [];
  const changed = vi.fn();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const advert = {
    protocol: 1,
    os: "linux",
    arch: "x64",
    version: "1.0.0",
    revision: "a".repeat(40),
    installedSha256: "d".repeat(64),
    handoff: { reads: [1, 2], writes: 2 },
  };
  const coordinator = new RunnerUpdateCoordinator({
    build: BUILD,
    now: () => 1_800_000_000_000,
    store: { read: async () => [], write: async () => {} },
    service: {
      connectedRunnerIds: () => ["r1"],
      isRegistered: () => true,
      automaticUpdates: () => false,
      updateIdle: async () => true,
      connectionEpoch: () => (live.online === false ? undefined : 1),
      selfUpdate: () => ({ advert, epoch: 1, updateRequired: false }),
      onConnectionChange: () => () => {},
      onUpdateStatus: () => () => {},
      offerUpdate: (_runner: string, attemptId: string) => {
        offers.push(attemptId);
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
      current: () => undefined,
      begin: async () => ({}),
      release: async () => {},
      endBy: async () => {},
      setStopPhase() {},
    } as never,
    artifacts: () =>
      ({
        updateEnabled: true,
        updateUnavailable: () => live.unavailable === true,
        getUpdate: () =>
          live.getUpdate?.() ?? Promise.resolve({ manifest: MANIFEST }),
        prepareUpdate,
      }) as never,
    logger,
    changed,
  });
  open.push(coordinator);
  return { coordinator, offers, changed, logger };
}

it("holds an Update while the build is prepared, then offers it", async () => {
  const ready = deferred<unknown>();
  const prepare = vi.fn((_arch: string) => ready.promise);
  const { coordinator, offers, changed } = harness(prepare);
  await coordinator.start();

  // Answered at once: the runner isn't asked to download anything yet.
  const { attemptId } = await coordinator.request("r1", "update", {
    hold: true,
  });
  expect(coordinator.view("r1")?.attempt).toEqual({
    id: attemptId,
    phase: "preparing",
    version: BUILD.version,
  });
  expect(offers).toEqual([]);
  // A second click shares the request; a force can't start beside it.
  expect(await coordinator.request("r1", "update", { hold: true })).toEqual({
    attemptId,
  });
  await expect(
    coordinator.forceUpdate("r1", undefined, { hold: true })
  ).rejects.toMatchObject({ code: "update_in_progress", attemptId });

  const opened = coordinator.request("r1", "update");
  ready.resolve({ manifest: MANIFEST });
  expect(await opened).toEqual({ attemptId });
  expect(offers).toEqual([attemptId]);
  expect(coordinator.view("r1")?.attempt).toMatchObject({
    id: attemptId,
    phase: "staging",
  });
  // The saved attempt publishes itself.
  expect(changed).not.toHaveBeenCalled();
});

it("shows why the build couldn't be prepared, and offers Update again", async () => {
  const ready = deferred<unknown>();
  const warmed = deferred();
  const prepare = vi
    .fn((_arch: string) => ready.promise)
    .mockImplementationOnce(() => {
      warmed.resolve();
      return Promise.resolve({ manifest: MANIFEST });
    });
  const { coordinator, offers, changed } = harness(prepare);
  await coordinator.start();
  // Let the warm-up on connection take the first implementation.
  await warmed.promise;

  const opened = coordinator.request("r1", "update");
  ready.reject(new Error("gzip failed"));
  await expect(opened).rejects.toMatchObject({ code: "preparation_failed" });
  expect(offers).toEqual([]);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(coordinator.view("r1")).toEqual({
    available: { version: BUILD.version, action: "update" },
    result: {
      state: "deferred",
      reason: "preparation_failed",
      version: BUILD.version,
    },
  });

  // The next Update starts clean and goes through.
  prepare.mockImplementation(() => Promise.resolve({ manifest: MANIFEST }));
  const { attemptId } = await coordinator.request("r1", "update");
  expect(offers).toEqual([attemptId]);
  expect(coordinator.view("r1")?.result).toBeUndefined();
});

it("prepares the build for a runner that needs it before anyone clicks", async () => {
  const warmed = deferred();
  const prepare = vi.fn(async (_arch: string) => {
    warmed.resolve();
    return { manifest: MANIFEST };
  });
  const { coordinator, offers } = harness(prepare);
  await coordinator.start();
  await warmed.promise;
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledWith("x64");
  expect(offers).toEqual([]);
  expect(coordinator.view("r1")?.attempt).toBeUndefined();
});

it("shows a failed download even while the source holds that build back", async () => {
  const live: Parameters<typeof harness>[1] = {};
  const { coordinator, offers } = harness(
    async () => ({ manifest: MANIFEST }),
    live
  );
  await coordinator.start();
  // As the real source does: a failed getUpdate holds the arch back.
  live.getUpdate = async () => {
    live.unavailable = true;
    throw Object.assign(new Error("bad signature"), {
      problem: { reason: "verification_failed" },
    });
  };
  const { attemptId } = await coordinator.request("r1", "update", {
    hold: true,
  });
  await expect(coordinator.request("r1", "update")).rejects.toMatchObject({
    code: "download_unverified",
  });
  expect(offers).toEqual([]);
  // No Update to offer, but the reason stays on the row.
  expect(coordinator.view("r1")).toEqual({
    result: {
      state: "deferred",
      reason: "download_unverified",
      version: BUILD.version,
    },
  });
  expect(attemptId).toBeTruthy();
});

it("says why a held Update ended when the runner left during preparation", async () => {
  const ready = deferred<unknown>();
  const warmed = deferred();
  const prepare = vi
    .fn((_arch: string) => ready.promise)
    .mockImplementationOnce(() => {
      warmed.resolve();
      return Promise.resolve({ manifest: MANIFEST });
    });
  const live: Parameters<typeof harness>[1] = {};
  const { coordinator, offers, changed, logger } = harness(prepare, live);
  await coordinator.start();
  await warmed.promise;

  const { attemptId } = await coordinator.request("r1", "update", {
    hold: true,
  });
  const opened = coordinator.request("r1", "update");
  live.online = false;
  ready.resolve({ manifest: MANIFEST });
  await expect(opened).rejects.toMatchObject({ code: "offline" });
  expect(offers).toEqual([]);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(
    expect.objectContaining({ runnerId: "r1", attemptId }),
    "runner update could not be started"
  );
  live.online = true;
  expect(coordinator.view("r1")?.result).toEqual({
    state: "deferred",
    reason: "interrupted",
    version: BUILD.version,
  });
});
