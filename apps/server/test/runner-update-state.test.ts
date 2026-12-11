import "./setup-runner-identity.js";
import { PassThrough } from "node:stream";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeRunnerUpdateState } from "../src/routes/runner-update-state.js";
import { registerRunnerRoutes } from "../src/routes/runners.js";
import { registerLaunchTargetRoutes } from "../src/routes/launch-targets.js";
import { UiEventBroker } from "../src/server/ui-events.js";
import { createTestSnapshots } from "./helpers/runner-host-public.js";

describe("computeRunnerUpdateState", () => {
  it("reports current for healthy, offline, pending, revoked, and with-dispatch runners", () => {
    expect(
      computeRunnerUpdateState({ status: "online", updateMode: "self" })
    ).toEqual({ updateState: "current" });
    expect(
      computeRunnerUpdateState({ status: "offline", updateMode: "self" })
    ).toEqual({ updateState: "current" });
    expect(
      computeRunnerUpdateState({
        status: "pending",
        updateMode: "self",
        updateRequired: true,
      })
    ).toEqual({ updateState: "current" });
    expect(
      computeRunnerUpdateState({
        status: "revoked",
        updateMode: "self",
        updateRequired: true,
      })
    ).toEqual({ updateState: "current" });
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "with-dispatch",
        updateRequired: true,
      })
    ).toEqual({ updateState: "current" });
  });

  it("reports updating with working agent count while waiting for turns to finish", () => {
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        health: { working: 1 },
        update: {
          available: { version: "2.0.0-beta.16", action: "update" },
        },
      })
    ).toEqual({
      updateState: "updating",
      updateDetail: { workingAgents: 1, targetVersion: "2.0.0-beta.16" },
    });

    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        health: { working: 2 },
        update: {
          attempt: {
            id: "att_1",
            phase: "draining",
            agents: 2,
            version: "2.0.0-beta.16",
          },
        },
      })
    ).toEqual({
      updateState: "updating",
      updateDetail: { workingAgents: 2, targetVersion: "2.0.0-beta.16" },
    });
  });

  it("reports updating with target version during active update phases and mid-switch disconnect", () => {
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        health: { working: 0 },
        update: {
          available: { version: "2.0.0-beta.16", action: "update" },
        },
      })
    ).toEqual({
      updateState: "updating",
      updateDetail: { targetVersion: "2.0.0-beta.16" },
    });

    expect(
      computeRunnerUpdateState({
        status: "offline",
        updateMode: "self",
        update: {
          attempt: {
            id: "att_2",
            phase: "switching",
            version: "2.0.0-beta.16",
            held: true,
          },
        },
      })
    ).toEqual({
      updateState: "updating",
      updateDetail: { targetVersion: "2.0.0-beta.16" },
    });

    // Compatible runner in unheld staging still accepts work -> current.
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: false,
        update: {
          attempt: {
            id: "att_stage",
            phase: "staging",
            version: "2.0.0-beta.16",
          },
        },
      })
    ).toEqual({ updateState: "current" });

    // Compatible runner in draining / interrupting / held phase blocks new work -> updating.
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: false,
        update: {
          attempt: {
            id: "att_drain",
            phase: "draining",
            agents: 1,
            version: "2.0.0-beta.16",
          },
        },
      })
    ).toEqual({
      updateState: "updating",
      updateDetail: { workingAgents: 1, targetVersion: "2.0.0-beta.16" },
    });

    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        pendingAttemptId: "att_3",
        targetVersion: "2.0.0-beta.16",
      })
    ).toEqual({
      updateState: "updating",
      updateDetail: { targetVersion: "2.0.0-beta.16" },
    });
  });

  it("reports needs_update when automatic recovery cannot proceed", () => {
    // Missing self-update / no available artifact
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        health: { working: 0 },
      })
    ).toEqual({
      updateState: "needs_update",
      updateDetail: { manualAction: "update_runner" },
    });

    // Artifact verification blocked
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        softwareBlocked: true,
        update: {
          available: { version: "2.0.0-beta.16", action: "update" },
        },
      })
    ).toEqual({
      updateState: "needs_update",
      updateDetail: { manualAction: "update_runner" },
    });

    // Refused below the update-only contract floor
    expect(
      computeRunnerUpdateState({
        status: "offline",
        updateMode: "self",
        connectionRefusal: { reason: "unsupported_contract", contract: 6 },
      })
    ).toEqual({
      updateState: "needs_update",
      updateDetail: { manualAction: "update_runner" },
    });

    // Runner floor refused downgrade
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        update: {
          result: { state: "deferred", reason: "downgrade" },
          available: { version: "2.0.0-beta.16", action: "update" },
        },
      })
    ).toEqual({
      updateState: "needs_update",
      updateDetail: { manualAction: "update_runner" },
    });

    // Runner is newer than rolled-back Dispatch server
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        update: {
          result: { state: "deferred", reason: "runner_newer" },
        },
      })
    ).toEqual({
      updateState: "needs_update",
      updateDetail: { manualAction: "update_server" },
    });

    // Build failed previously and is suppressed until operator retries
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        update: {
          available: { version: "2.0.0-beta.16", action: "retry" },
        },
      })
    ).toEqual({
      updateState: "needs_update",
      updateDetail: {
        manualAction: "retry_update",
        targetVersion: "2.0.0-beta.16",
      },
    });

    // Automatic recovery paused/skipped after retries or cancellation
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        update: {
          result: {
            state: "deferred",
            reason: "drain_timeout",
            automaticSkipped: true,
          },
          available: { version: "2.0.0-beta.16", action: "update" },
        },
      })
    ).toEqual({
      updateState: "needs_update",
      updateDetail: {
        manualAction: "retry_update",
        targetVersion: "2.0.0-beta.16",
      },
    });
  });

  it("handles cancelling attempts based on whether updateRequired is set", () => {
    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        update: { attempt: { id: "att_c", phase: "cancelling" } },
      })
    ).toEqual({ updateState: "current" });

    expect(
      computeRunnerUpdateState({
        status: "online",
        updateMode: "self",
        updateRequired: true,
        update: { attempt: { id: "att_c", phase: "cancelling" } },
      })
    ).toEqual({
      updateState: "needs_update",
      updateDetail: { manualAction: "update_runner" },
    });
  });
});

describe("runner and launch-target routes expose server-computed updateState", () => {
  const apps: ReturnType<typeof Fastify>[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
  });

  const baseCapabilities = {
    revoke: true,
    rename: true,
    ideOpen: false,
    repositoryPicker: true,
  };

  it("exposes updateState and updateDetail on /api/runners and /api/v1/launch-targets", async () => {
    const app = Fastify();
    apps.push(app);
    const entries = [
      {
        id: "local",
        name: "Local",
        status: "online" as const,
        isDefault: true,
        builtIn: true,
        updateMode: "with-dispatch" as const,
        engineManagement: true,
        githubManagement: true,
        repositoryPicker: true,
        launchFields: {},
        capabilities: { ...baseCapabilities, revoke: false, rename: false },
      },
      {
        id: "rnr_draining",
        name: "Draining",
        status: "online" as const,
        isDefault: false,
        builtIn: false,
        updateMode: "self" as const,
        updateRequired: true,
        health: {
          version: "2.0.0-beta.15",
          cpuPercent: 10,
          memoryUsed: 1,
          memoryTotal: 2,
          sessions: 1,
          working: 1,
        },
        engineManagement: false,
        githubManagement: true,
        repositoryPicker: true,
        launchFields: { runner: "rnr_draining" },
        capabilities: baseCapabilities,
      },
      {
        id: "rnr_manual",
        name: "Manual",
        status: "online" as const,
        isDefault: false,
        builtIn: false,
        updateMode: "self" as const,
        updateRequired: true,
        health: {
          version: "2.0.0-beta.15",
          cpuPercent: 5,
          memoryUsed: 1,
          memoryTotal: 2,
          sessions: 0,
          working: 0,
        },
        engineManagement: false,
        githubManagement: true,
        repositoryPicker: true,
        launchFields: { runner: "rnr_manual" },
        capabilities: baseCapabilities,
      },
      {
        id: "rnr_newer",
        name: "Newer",
        status: "online" as const,
        isDefault: false,
        builtIn: false,
        updateMode: "self" as const,
        updateRequired: true,
        engineManagement: false,
        githubManagement: true,
        repositoryPicker: true,
        launchFields: { runner: "rnr_newer" },
        capabilities: baseCapabilities,
      },
    ];
    const updates = {
      view: (id: string) => {
        if (id === "rnr_draining")
          return {
            available: { version: "2.0.0-beta.16", action: "update" as const },
          };
        if (id === "rnr_newer")
          return {
            result: {
              state: "deferred" as const,
              reason: "runner_newer" as const,
            },
          };
        return undefined;
      },
    };
    const software = {
      build: { version: "2.0.0-beta.16", revision: "abcdef123456" },
      artifacts: {
        enabled: true,
        preparationFailed: () => false,
        blocked: () => undefined,
      },
    };
    const callSpy = vi.fn(async () => ({ status: "signed-out" }));
    const directory = {
      managementList: async () => entries,
      for: () => ({
        connection: { state: "ready", epoch: 1 },
        settings: { modelReports: "availability" as const },
        describe: () => ({
          capabilities: {
            sources: {
              directory: true,
              repository: true,
              defaultBaseBranch: "main",
            },
          },
        }),
        call: callSpy,
      }),
    };

    await registerRunnerRoutes(app, {
      directory: directory as never,
      updates: updates as never,
      software,
    });
    await registerLaunchTargetRoutes(app, {
      runners: directory as never,
      updates: updates as never,
      software,
      agents: { getAgent: async () => null } as never,
      templates: {
        getTemplate: async () => null,
        listTemplates: async () => [],
      } as never,
      tasks: { store: {} } as never,
      projects: {
        list: async () => [],
        get: async () => null,
        getRepository: async () => null,
      },
      enabledAgentTypes: async () => ["claude"],
      inventory: async () => ({ entries: [] }),
      operate: (async () => ({})) as never,
      history: async () => ({ projects: [], projectOptions: [] }),
    });

    const runnersReply = await app.inject("/api/runners");
    expect(runnersReply.statusCode).toBe(200);
    const { runners } = runnersReply.json();
    expect(
      runners.map(
        (r: { id: string; updateState: string; updateDetail?: unknown }) => ({
          id: r.id,
          updateState: r.updateState,
          updateDetail: r.updateDetail,
        })
      )
    ).toEqual([
      { id: "local", updateState: "current", updateDetail: undefined },
      {
        id: "rnr_draining",
        updateState: "updating",
        updateDetail: { workingAgents: 1, targetVersion: "2.0.0-beta.16" },
      },
      {
        id: "rnr_manual",
        updateState: "needs_update",
        updateDetail: { manualAction: "update_runner" },
      },
      {
        id: "rnr_newer",
        updateState: "needs_update",
        updateDetail: { manualAction: "update_server" },
      },
    ]);

    const targetsReply = await app.inject("/api/v1/launch-targets");
    expect(targetsReply.statusCode).toBe(200);
    const { targets } = targetsReply.json();
    expect(
      targets.map(
        (t: { name: string; updateState: string; updateDetail?: unknown }) => ({
          name: t.name,
          updateState: t.updateState,
          updateDetail: t.updateDetail,
        })
      )
    ).toEqual([
      { name: "Local", updateState: "current", updateDetail: undefined },
      {
        name: "Draining",
        updateState: "updating",
        updateDetail: { workingAgents: 1, targetVersion: "2.0.0-beta.16" },
      },
      {
        name: "Manual",
        updateState: "needs_update",
        updateDetail: { manualAction: "update_runner" },
      },
      {
        name: "Newer",
        updateState: "needs_update",
        updateDetail: { manualAction: "update_server" },
      },
    ]);

    // repository-search skips update-only runners and only queries current ones.
    const search = await app.inject(
      "/api/v1/launch-targets/repository-search?q=org/repo"
    );
    expect(search.statusCode).toBe(200);
    expect(callSpy).toHaveBeenCalledTimes(1);

    // Working-agent count changes update updateDetail without churning launch target revision.
    const initialDraining = targets.find(
      (t: { name: string }) => t.name === "Draining"
    );
    entries[1]!.health = {
      ...entries[1]!.health!,
      working: 2,
    };
    const nextTargetsReply = await app.inject("/api/v1/launch-targets");
    expect(nextTargetsReply.statusCode).toBe(200);
    const nextDraining = nextTargetsReply
      .json()
      .targets.find((t: { name: string }) => t.name === "Draining");
    expect(nextDraining.updateDetail).toEqual({
      workingAgents: 2,
      targetVersion: "2.0.0-beta.16",
    });
    expect(nextDraining.revision).toBe(initialDraining.revision);
  });

  it("publishes runners.changed over SSE when health snapshot working count changes", () => {
    const snapshots = createTestSnapshots();
    const broker = new UiEventBroker();
    const stream = new PassThrough();
    const chunks: string[] = [];
    stream.on("data", (chunk) => chunks.push(chunk.toString("utf8")));
    const unsubscribe = broker.subscribe(stream);
    const stop = broker.watchRunnerSnapshots(snapshots);
    try {
      snapshots.set("rnr_1", "health", {
        health: {
          version: "2.0.0-beta.15",
          cpuPercent: 10,
          memoryUsed: 1,
          memoryTotal: 2,
          sessions: 1,
          working: 1,
        },
        healthReceivedAt: "2026-12-09T00:00:00.000Z",
      });
      snapshots.set("rnr_1", "health", {
        health: {
          version: "2.0.0-beta.15",
          cpuPercent: 5,
          memoryUsed: 1,
          memoryTotal: 2,
          sessions: 0,
          working: 0,
        },
        healthReceivedAt: "2026-12-09T00:00:05.000Z",
      });
      const events = chunks
        .join("")
        .split("\n\n")
        .filter((entry) => entry.includes("runners.changed"));
      const data = (entries: string[]) =>
        entries.map((entry) =>
          entry.split("\n").find((line) => line.startsWith("data: "))
        );
      // Load samples name their report, so clients skip engine rereads.
      expect(data(events)).toEqual([
        'data: {"type":"runners.changed","snapshot":"health"}',
        'data: {"type":"runners.changed","snapshot":"health"}',
      ]);
      chunks.length = 0;
      snapshots.set("rnr_1", "engine-status", [
        { id: "codex", version: "0.50.0" },
      ]);
      expect(data(chunks.join("").split("\n\n").filter(Boolean))).toEqual([
        'data: {"type":"runners.changed","snapshot":"engine-status"}',
      ]);
    } finally {
      stop();
      unsubscribe();
      stream.destroy();
    }
  });
});
