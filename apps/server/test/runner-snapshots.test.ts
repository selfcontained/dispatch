import Fastify from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { EngineScope } from "@dispatch/runner-protocol/engine-management";

import { EngineManager } from "../src/agents/remote/engine-manager.js";
import { registerRunnerGitHub } from "../src/routes/runner-github.js";
import { registerRunnerRoutes } from "../src/routes/runners.js";
import { RunnerSnapshots, runnerReports } from "../src/runners/snapshots.js";
import { runTestMigrations, setupTestDb, teardownTestDb } from "./db/setup.js";

const SCOPES: Array<[string, EngineScope, string]> = [
  ["Local", { kind: "local" }, "local"],
  ["a remote runner", { kind: "runner", runnerId: "rnr_ubu" }, "rnr_ubu"],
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
  const call = async (op: string, request: Record<string, unknown>) => {
    calls.push(op);
    if (!reachable) throw new Error("The runner is unavailable.");
    if (op === "engine.list") return { entries: [ENTRY] };
    if (op === "engine.update.inspect")
      return {
        status: {
          ...ENTRY,
          path: "/usr/local/bin/claude",
          install: "",
          update: {
            realPath: null,
            source: "npm",
            canUpdate: true,
            reason: "",
            command: "npm i -g @anthropic-ai/claude-code",
            latestVersion: "2.2.0",
            latestPending: false,
            available: true,
          },
        },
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
    goOffline: () => {
      reachable = false;
    },
  };
}

function manager(
  runner: ReturnType<typeof countingRunner>,
  snapshots: RunnerSnapshots
) {
  const updates = { read: async () => ({}) };
  return new EngineManager({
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
      const snapshots = new RunnerSnapshots(pool);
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
      const before = new RunnerSnapshots(pool);
      await manager(runner, before).refresh(scope);
      before.set(runnerId, "github", { status: "signed-in", login: "octocat" });
      await before.flush();

      // A new process: memory is gone, and the runner has not reconnected.
      runner.goOffline();
      runner.calls.length = 0;
      const after = new RunnerSnapshots(pool);
      await after.load();
      const engines = manager(runner, after);
      expect(await engines.inventory(scope)).toEqual([ENTRY]);
      expect((await engines.presentation(scope))[0]?.version).toBe("2.1.0");
      expect(runner.calls).toEqual([]);

      const app = Fastify();
      registerRunnerGitHub(
        app,
        { for: () => runner as never },
        undefined,
        after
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
        const snapshots = new RunnerSnapshots(null);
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

    it("refreshes the snapshot when the runner reports, and keeps it when the runner can't be reached", async () => {
      const runner = countingRunner();
      const snapshots = new RunnerSnapshots(pool);
      const engines = manager(runner, snapshots);
      await engines.refresh(scope);
      runner.goOffline();
      await engines.refresh(scope);
      expect(snapshots.get(runnerId, "engines")).toEqual([ENTRY]);
    });
  });
});
