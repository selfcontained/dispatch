import type { RunnerSnapshotsService as RunnerSnapshots } from "@dispatch/runner-host";
import { createTestSnapshots } from "./helpers/runner-host-public.js";
import { createTestEngineManager } from "./helpers/runner-host-public.js";
import { hostEnginePorts } from "./helpers/runner-host-ports.js";
import Fastify from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { EngineScope } from "@dispatch/runner-protocol/engine-management";

import {
  registerRunnerGitHub,
  RunnerGitHubAccounts,
} from "../src/routes/runner-github.js";
import { registerRunnerRoutes } from "../src/routes/runners.js";

import { runnerReports } from "./helpers/runner-host-public.js";
import { runTestMigrations, setupTestDb, teardownTestDb } from "./db/setup.js";

const SCOPES: Array<[string, EngineScope, string]> = [
  ["Local", { runnerId: "local" }, "local"],
  ["a remote runner", { runnerId: "rnr_ubu" }, "rnr_ubu"],
];

const ENTRY = {
  id: "claude" as const,
  label: "Claude Code",
  installed: true,
  signedIn: true,
  version: "2.1.0",
  detail: "dev@example.com",
  actions: ["update" as const, "login" as const],
};

/** A runner that answers engine reads and counts every call it receives. */
function countingRunner() {
  const calls: string[] = [];
  let reachable = true;
  /** What the machine has now; tests change it to model an action. */
  const now = { ...ENTRY, latestPending: false };
  const entry = () => {
    const { latestPending: _pending, ...rest } = now;
    return rest;
  };
  const call = async (op: string, request: Record<string, unknown>) => {
    calls.push(op);
    if (!reachable) throw new Error("The runner is unavailable.");
    if (op === "engine.list") return { entries: [entry()] };
    if (op === "engine.login.status")
      return {
        id: request.loginId,
        engine: "claude",
        status: "succeeded",
        needsCode: false,
        finishedAt: new Date().toISOString(),
      };
    if (op === "engine.status")
      return {
        engines: [
          {
            ...entry(),
            path: "/usr/local/bin/claude",
            install: "",
            update: {
              realPath: null,
              source: "npm",
              canUpdate: true,
              reason: "",
              command: "npm i -g @anthropic-ai/claude-code",
              latestVersion: now.latestPending ? null : "2.2.0",
              latestPending: now.latestPending,
              available: !now.latestPending,
            },
          },
        ],
      };
    if (op === "engine.plugin.status")
      return {
        installed: true,
        enabled: true,
        currentVersion: "1.0.0",
        latestVersion: "1.0.0",
        updateAvailable: false,
        engine: request.engine,
      };
    if (op === "github.account")
      return { status: "signed-in", login: "octocat" };
    throw new Error(`unexpected ${op}`);
  };
  return {
    calls,
    call,
    now,
    goOffline: () => {
      reachable = false;
    },
  };
}

function manager(
  runner: ReturnType<typeof countingRunner>,
  snapshots: RunnerSnapshots,
  operations: Record<string, unknown> = {}
) {
  const updates = { read: async () => operations };
  return createTestEngineManager({
    ...hostEnginePorts,
    snapshots,
    local: { engines: runner, updates } as never,
    engineActions: {
      calls: () => runner as never,
      models: () => ({ defaultModel: null, models: [] }),
      usage: () => ({}) as never,
      updates: () => updates as never,
    },
  });
}

describe("runner snapshots", () => {
  let pool: Pool;
  beforeAll(async () => {
    pool = await setupTestDb();
    await runTestMigrations();
  });
  afterAll(async () => {
    await teardownTestDb();
  });

  describe.each(SCOPES)("on %s", (_name, scope, runnerId) => {
    it("answers engine reads from the snapshot without asking the runner", async () => {
      const runner = countingRunner();
      const snapshots = createTestSnapshots(pool);
      const engines = manager(runner, snapshots);
      await engines.refresh(scope);
      runner.calls.length = 0;

      expect(await engines.inventory(scope)).toEqual([ENTRY]);
      const [status] = await engines.presentation(scope);
      expect(status?.update).toMatchObject({
        latestVersion: "2.2.0",
        available: true,
        operation: null,
      });
      expect(await engines.plugins(scope, ["claude"])).toMatchObject([
        { agentType: "claude", installed: true },
      ]);
      expect(runner.calls).toEqual([]);
    });

    it("keeps the last-known details after the runner disconnects and the server restarts", async () => {
      const runner = countingRunner();
      const before = createTestSnapshots(pool);
      await manager(runner, before).refresh(scope);
      before.set(runnerId, "github", { status: "signed-in", login: "octocat" });
      await before.flush();

      // A new process: memory is gone, and the runner has not reconnected.
      runner.goOffline();
      runner.calls.length = 0;
      const after = createTestSnapshots(pool);
      await after.load();
      const engines = manager(runner, after);
      expect(await engines.inventory(scope)).toEqual([ENTRY]);
      expect((await engines.presentation(scope))[0]?.version).toBe("2.1.0");
      expect(runner.calls).toEqual([]);

      const app = Fastify();
      registerRunnerGitHub(
        app,
        { for: () => runner as never },
        new RunnerGitHubAccounts(after)
      );
      await registerRunnerRoutes(app, {
        directory: {
          managementList: async () => [
            {
              id: runnerId,
              name: runnerId,
              status: "offline",
              engineScope: scope,
              launchFields: {},
              githubManagement: false,
            } as never,
          ],
        } as never,
        snapshots: after,
      });
      const list = await app.inject({ method: "GET", url: "/api/runners" });
      expect(list.json().runners[0]).toMatchObject({
        engines: [ENTRY],
        lastKnown: {
          github: { status: "signed-in", login: "octocat" },
          engineStatus: [{ id: "claude", version: "2.1.0" }],
          plugins: expect.arrayContaining([
            expect.objectContaining({ agentType: "claude" }),
          ]),
        },
      });
      const github = await app.inject({
        method: "GET",
        url: `/api/v1/runners/${runnerId}/github`,
      });
      expect(github.json()).toEqual({ status: "signed-in", login: "octocat" });
      expect(runner.calls).toEqual([]);
      await app.close();
    });

    it.each([
      ["engine_missing", { installed: false, signedIn: null, version: null }],
      ["signed_out", { installed: true, signedIn: false }],
      [
        "incompatible",
        { installed: true, compatibilityError: "requires 1.5.0 or later" },
      ],
    ] as const)(
      "corrects the stored engine when a launch proves it stale (%s)",
      async (kind, expected) => {
        const runner = countingRunner();
        const snapshots = createTestSnapshots(null);
        await manager(runner, snapshots).refresh(scope);
        runner.calls.length = 0;
        const reports = runnerReports(snapshots, async () => [
          { id: runnerId, name: "Studio" },
        ]);
        expect(await reports.names(runnerId, "claude")).toEqual({
          runnerName: "Studio",
          engineName: "Claude Code",
        });
        reports.stale({
          kind,
          engine: "claude",
          runnerId,
          detail: "requires 1.5.0 or later",
        });
        expect(snapshots.get(runnerId, "engines")).toEqual([
          expect.objectContaining(expected),
        ]);
        expect(snapshots.get(runnerId, "engine-status")).toEqual([
          expect.objectContaining(expected),
        ]);
        expect(runner.calls).toEqual([]);
      }
    );

    it("keeps the stored status when a finished operation can't be re-read offline", async () => {
      const runner = countingRunner();
      const snapshots = createTestSnapshots(null);
      await manager(runner, snapshots).refresh(scope);
      runner.goOffline();
      const later = new Date(Date.now() + 60_000).toISOString();
      const engines = manager(runner, snapshots, {
        claude: { id: "op", status: "failed", finishedAt: later },
      });
      const [status] = await engines.presentation(scope);
      expect(status).toMatchObject({ id: "claude", version: "2.1.0" });
      expect(snapshots.get(runnerId, "engine-status")).toHaveLength(1);
    });

    it("re-reads the engines once an install or update finishes", async () => {
      const runner = countingRunner();
      const snapshots = createTestSnapshots(null);
      await manager(runner, snapshots).refresh(scope);
      runner.now.version = "2.2.0";
      const later = new Date(Date.now() + 60_000).toISOString();
      const engines = manager(runner, snapshots, {
        claude: { id: "op", status: "succeeded", finishedAt: later },
      });
      await engines.presentation(scope);
      expect(await engines.inventory(scope)).toEqual([
        expect.objectContaining({ version: "2.2.0" }),
      ]);
    });

    it("re-reads the snapshot when a sign-in succeeds, before answering", async () => {
      const runner = countingRunner();
      runner.now.signedIn = false;
      const snapshots = createTestSnapshots(null);
      const engines = manager(runner, snapshots);
      await engines.refresh(scope);
      expect((await engines.inventory(scope))?.[0]?.signedIn).toBe(false);
      runner.now.signedIn = true;
      const ack = await engines.rpc(scope, {
        type: "login_status",
        loginId: "login-1",
      });
      expect(ack).toMatchObject({ ok: true, login: { status: "succeeded" } });
      expect((await engines.inventory(scope))?.[0]?.signedIn).toBe(true);
    });

    it("checks again shortly while the latest version is still being looked up", async () => {
      vi.useFakeTimers();
      try {
        const runner = countingRunner();
        runner.now.latestPending = true;
        const snapshots = createTestSnapshots(null);
        const engines = manager(runner, snapshots);
        await engines.refresh(scope);
        expect((await engines.presentation(scope))[0]?.update).toMatchObject({
          latestPending: true,
        });
        runner.now.latestPending = false;
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await engines.presentation(scope))[0]?.update).toMatchObject({
          latestPending: false,
          latestVersion: "2.2.0",
          available: true,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("refreshes the snapshot when the runner reports, and keeps it when the runner can't be reached", async () => {
      const runner = countingRunner();
      const snapshots = createTestSnapshots(pool);
      const engines = manager(runner, snapshots);
      await engines.refresh(scope);
      runner.goOffline();
      await engines.refresh(scope);
      expect(snapshots.get(runnerId, "engines")).toEqual([ENTRY]);
    });
  });

  describe("GitHub account", () => {
    const signedIn = (login: string) =>
      ({ status: "signed-in", login }) as const;

    it("notices an account change a background read finds", async () => {
      const changed = vi.fn();
      const accounts = new RunnerGitHubAccounts(
        createTestSnapshots(null),
        changed
      );
      await accounts.background("rnr_ubu", async () => signedIn("octocat"));
      changed.mockClear();
      await accounts.background("rnr_ubu", async () => signedIn("octocat"));
      expect(changed).not.toHaveBeenCalled();
      await accounts.background("rnr_ubu", async () => signedIn("hubot"));
      expect(changed).toHaveBeenCalledWith("rnr_ubu");
      expect(accounts.stored("rnr_ubu")).toEqual(signedIn("hubot"));
    });

    it("drops a background read begun while a sign-out was running", async () => {
      const accounts = new RunnerGitHubAccounts(createTestSnapshots(null));
      accounts.record("rnr_ubu", signedIn("octocat"));
      accounts.act("rnr_ubu"); // logout sent
      let finish!: (status: ReturnType<typeof signedIn>) => void;
      const slow = accounts.background(
        "rnr_ubu",
        () => new Promise((resolve) => (finish = resolve))
      );
      accounts.act("rnr_ubu"); // logout answered
      accounts.record("rnr_ubu", { status: "signed-out" });
      finish(signedIn("octocat"));
      await slow;
      expect(accounts.stored("rnr_ubu")).toEqual({ status: "signed-out" });
    });

    it("lets a background read settle a sign-in nobody is watching", async () => {
      const changed = vi.fn();
      const accounts = new RunnerGitHubAccounts(
        createTestSnapshots(null),
        changed
      );
      accounts.record("rnr_ubu", { status: "signed-out" });
      accounts.act("rnr_ubu");
      accounts.record("rnr_ubu", {
        status: "pending",
        code: "ABCD-1234",
      } as never);
      await accounts.background("rnr_ubu", async () => ({
        status: "signed-out",
      }));
      expect(accounts.signingIn.has("rnr_ubu")).toBe(true);
      await accounts.background("rnr_ubu", async () => signedIn("octocat"));
      expect(accounts.signingIn.has("rnr_ubu")).toBe(false);
      expect(accounts.stored("rnr_ubu")).toEqual(signedIn("octocat"));
      expect(changed).toHaveBeenLastCalledWith("rnr_ubu");
    });

    it("drops a background read that a sign-out overtook", async () => {
      const accounts = new RunnerGitHubAccounts(createTestSnapshots(null));
      accounts.record("rnr_ubu", signedIn("octocat"));
      let finish!: (status: ReturnType<typeof signedIn>) => void;
      const slow = accounts.background(
        "rnr_ubu",
        () => new Promise((resolve) => (finish = resolve))
      );
      accounts.act("rnr_ubu");
      accounts.record("rnr_ubu", { status: "signed-out" });
      finish(signedIn("octocat"));
      await slow;
      expect(accounts.stored("rnr_ubu")).toEqual({ status: "signed-out" });
    });
  });
});

describe("snapshot shutdown", () => {
  it("drains accepted writes and refuses late reports", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const snapshots = createTestSnapshots({ query } as unknown as Pool);
    snapshots.set("local", "health", { version: 1 });
    const close = snapshots.close(1000);
    snapshots.set("local", "health", { version: 2 });
    expect(await close).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    expect(snapshots.get("local", "health")).toEqual({ version: 1 });
  });

  it("bounds a stuck write and discards queued and late reports", async () => {
    vi.useFakeTimers();
    try {
      const pending = Promise.withResolvers<{ rows: never[] }>();
      const query = vi.fn().mockReturnValue(pending.promise);
      const snapshots = createTestSnapshots({ query } as unknown as Pool);
      snapshots.set("local", "health", { version: 1 });
      await Promise.resolve();
      snapshots.set("local", "github", { status: "signed-out" });
      const close = snapshots.close(5000);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await close).toBe(false);
      snapshots.set("local", "health", { version: 2 });
      pending.resolve({ rows: [] });
      await snapshots.flush();
      expect(query).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles a failed write during close", async () => {
    const query = vi.fn().mockRejectedValue(new Error("database unavailable"));
    const warn = vi.fn();
    const snapshots = createTestSnapshots({ query } as unknown as Pool, {
      warn,
    });
    snapshots.set("local", "health", {});
    expect(await snapshots.close(1000)).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });
});
