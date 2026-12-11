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
vi.mock("../src/runners/local.js", async (importActual) => ({
  ...(await importActual<object>()),
  createLocalCheckoutRunner: fakeRunner,
}));
vi.mock("../src/runners/enrolled/checkout.js", async (importActual) => ({
  ...(await importActual<object>()),
  createEnrolledCheckoutRunner: fakeRunner,
}));

const { runnerDirectory } = await import("../src/runners/directory.js");
const { RunnerSnapshots } = await import("../src/runners/snapshots.js");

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

it("keeps device challenges in memory, clears them on reconnect, and persists only terminal state", async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const snapshots = new RunnerSnapshots({ query });
  const login = {
    id: "one",
    engine: "claude",
    status: "waiting",
    needsCode: true,
    expiresAt: "2026-12-08T12:15:00Z",
    userCode: "SECRET-DEVICE",
    url: "https://example.com/device",
  };
  const pending = {
    status: "pending",
    code: "SECRET-DEVICE",
    verificationUrl: "https://github.com/login/device",
  };
  snapshots.set("runner", "engine-logins", [login]);
  snapshots.set("runner", "github", pending);
  snapshots.set("runner", "github-login", {
    type: "github_login_update",
    phase: "waiting",
    account: pending,
  });
  expect(snapshots.view("runner")?.github).toEqual(pending);
  await snapshots.flush();
  expect(JSON.stringify(query.mock.calls)).not.toContain("SECRET-DEVICE");
  expect(JSON.stringify(query.mock.calls)).not.toContain("example.com/device");
  snapshots.clearPendingSignIns("runner");
  expect(snapshots.get("runner", "engine-logins")).toEqual([]);
  expect(snapshots.get("runner", "github")).toBeUndefined();
  expect(snapshots.get("runner", "github-login")).toBeUndefined();
  snapshots.set("runner", "github", { status: "signed-in", login: "octocat" });
  await snapshots.flush();
  expect(JSON.stringify(query.mock.calls)).toContain("octocat");
});
it("does not restore pending device challenges from an older persisted snapshot", async () => {
  const pending = { status: "pending", code: "OLD-CODE" };
  const query = vi.fn().mockResolvedValue({
    rows: [
      {
        runner_id: "runner",
        kind: "github",
        value: pending,
        received_at: new Date(),
      },
      {
        runner_id: "runner",
        kind: "github-login",
        value: {
          type: "github_login_update",
          phase: "waiting",
          account: pending,
        },
        received_at: new Date(),
      },
      {
        runner_id: "runner",
        kind: "engine-logins",
        value: [
          {
            id: "old",
            engine: "claude",
            status: "waiting",
            needsCode: true,
            userCode: "OLD-CODE",
          },
        ],
        received_at: new Date(),
      },
    ],
  });
  const snapshots = new RunnerSnapshots({ query });
  await snapshots.load();
  expect(snapshots.get("runner", "github")).toBeUndefined();
  expect(snapshots.get("runner", "github-login")).toBeUndefined();
  expect(snapshots.get("runner", "engine-logins")).toEqual([]);
});
