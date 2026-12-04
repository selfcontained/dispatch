import { describe, expect, it, vi } from "vitest";

/** Every runner the directory builds is this fake, so every call is seen. */
const calls = vi.hoisted(() => [] as string[]);
const fakeRunner = vi.hoisted(() => () => ({
  connection: { state: "ready", epoch: 1 },
  describe: () => ({ capabilities: {} }),
  call: async (op: string) => {
    calls.push(op);
    return {};
  },
}));
vi.mock(
  "../../../packages/runner-host/src/runners/local.js",
  async (importActual) => ({
    ...(await importActual<object>()),
    createLocalCheckoutRunner: fakeRunner,
  })
);
vi.mock(
  "../../../packages/runner-host/src/runners/enrolled/checkout.js",
  async (importActual) => ({
    ...(await importActual<object>()),
    createEnrolledCheckoutRunner: fakeRunner,
  })
);

const { runnerDirectory } =
  await import("../../../packages/runner-host/src/runners/directory.js");
const { RunnerSnapshots } =
  await import("../../../packages/runner-host/src/runners/snapshots.js");

const HEALTH = {
  health: {
    version: "1.8.1",
    sessions: 2,
    working: 1,
    cpu: 3,
    memoryUsed: 1,
    memoryTotal: 2,
  },
  healthReceivedAt: "2026-12-03T00:00:00.000Z",
};

describe("listing runners with a snapshot", () => {
  it.each([false, true])(
    "reads both runners from snapshots and requires fresh health (stale=%s)",
    async (stale) => {
      const snapshots = new RunnerSnapshots(null);
      const report = {
        ...HEALTH,
        healthReceivedAt: new Date(
          Date.now() - (stale ? 90_000 : 0)
        ).toISOString(),
      };
      snapshots.set("local", "health", report);
      snapshots.set("rnr_ubu", "health", report);
      const remote = {
        list: async () => [
          {
            id: "rnr_ubu",
            name: "ubu",
            status: "online",
            githubManagement: true,
            health: HEALTH.health,
          },
        ],
      };
      const directory = runnerDirectory({
        remote: remote as never,
        snapshots,
      });

      const runners = await directory.managementList();

      expect(runners.map((runner) => [runner.id, runner.status])).toEqual([
        ["local", stale ? "offline" : "online"],
        ["rnr_ubu", stale ? "offline" : "online"],
      ]);
      expect(runners[0]).toMatchObject(report);
      expect(runners[1]?.health).toEqual(HEALTH.health);
      expect(calls).toEqual([]);
    }
  );
});
