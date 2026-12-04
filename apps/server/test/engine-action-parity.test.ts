import { hostEnginePorts } from "./helpers/runner-host-ports.js";
import { localRunnerSettings } from "../../../packages/runner-host/src/runners/settings-namespace.js";
import { PLUGIN_ENGINES } from "@dispatch/runner-protocol/plugin-engines";
import { PLUGIN_ID } from "@dispatch/runner-protocol/distribution";
import { afterEach, expect, it, vi } from "vitest";
import { ACP_ENGINE_IDS } from "@dispatch/runner-protocol/host";
import {
  ENGINE_HOST_CALLS,
  isEngineOperation,
  ENGINE_OPERATION_SUPPORT,
  RUNNER_ENGINES,
} from "@dispatch/runner-protocol/engine-management";
import { engineHandlers } from "../../../packages/runner/src/core/engines.js";
import { enrolledEngineCalls } from "../../../packages/runner/src/workload/agents/remote/machine-operations.js";
import {
  defaultEngineInstall,
  localEngineWorkload,
  EngineRunnerExecutor,
} from "../../../packages/runner/src/workload/agents/remote/engine-runner-executor.js";
const state = vi.hoisted(() => ({ installed: false }));
vi.mock(
  "../../../packages/runner/src/workload/agents/engine-availability.js",
  async (original) => ({
    ...(await original<object>()),
    engineStatuses: async () =>
      RUNNER_ENGINES.map((id) => ({
        id,
        installed: state.installed,
        path: state.installed ? `/fixture/${id}` : null,
        version: state.installed ? "2.0.0" : null,
      })),
    withEngineVersions: async (rows: unknown[]) => rows,
  })
);
vi.mock(
  "../../../packages/runner/src/workload/agents/engine-updates.js",
  async (original) => ({
    ...(await original<object>()),
    inspectInstallation: async () => ({
      canUpdate: true,
      run: { executable: "/fixture/updater", args: [] },
    }),
    withEngineUpdates: async (rows: object[]) =>
      rows.map((row) => ({ ...row, update: { canUpdate: true } })),
  })
);
vi.mock(
  "../../../packages/runner/src/workload/agents/engine-login.js",
  async (original) => ({
    ...(await original<object>()),
    EngineLogins: class {
      async status() {
        return { signedIn: true };
      }
      async start(engine: string) {
        return { id: engine, engine, status: "waiting" };
      }
      cancel(id: string) {
        return { id, status: "cancelled" };
      }
      close() {}
    },
  })
);
vi.mock(
  "../../../packages/runner/src/workload/agents/remote/engine-capability-worker.js",
  () => ({
    readCatalog: async () => ({
      models: [{ id: "fixture", label: "Fixture" }],
      defaultModel: "fixture",
    }),
  })
);
vi.mock(
  "../../../packages/runner/src/workload/shared/plugin-status.js",
  async (original) => ({
    ...(await original<object>()),
    createPluginStatusChecker: () => {
      const status = (agentType: string) => ({
        agentType,
        installed: true,
        enabled: true,
        currentVersion: "1.0.0",
        latestVersion: "1.0.0",
        updateAvailable: false,
        skillCount: 3,
      });
      const apply = async (engine: string) => ({
        status: status(engine),
        error: null,
        ranCommands: ["fixture"],
        probeFailed: false,
      });
      return {
        getStatus: async (engine: string) => status(engine),
        install: apply,
        update: apply,
      };
    },
  })
);
afterEach(() => vi.restoreAllMocks());
it("accounts for every protocol engine/action through both production handler assemblies", async () => {
  expect(RUNNER_ENGINES).toEqual(expect.arrayContaining([...ACP_ENGINE_IDS]));
  expect(Object.keys(ENGINE_OPERATION_SUPPORT).sort()).toEqual(
    [...ACP_ENGINE_IDS].sort()
  );
  const port = localEngineWorkload(
    {},
    { env: { HOME: "/fixture", PATH: "/fixture" } }
  );
  const executor = new EngineRunnerExecutor({
    uid: 1,
    gid: 1,
    env: { HOME: "/fixture", PATH: "/fixture" },
    engines: Object.fromEntries(
      RUNNER_ENGINES.map((id) => [
        id,
        {
          bin: `/fixture/${id}`,
          ...(id === "antigravity"
            ? {}
            : { install: defaultEngineInstall(id) }),
          update: { executable: "/fixture/updater", args: [] },
        },
      ])
    ),
    hostCall: async (op, request) => {
      const handlers = engineHandlers({ engines: port } as never);
      return (await handlers[op]!(request as never, {} as never)) as never;
    },
  });
  // No process, installer, credential read, or network call can escape this fake.
  vi.spyOn(executor as never, "run").mockImplementation((async (
    _bin: string,
    args: string[],
    _env: unknown,
    _timeout: unknown,
    chunk?: (text: string) => void
  ) => {
    chunk?.("2.0.0");
    return { code: state.installed || args[0] === "--version" ? 0 : 1 };
  }) as never);
  vi.spyOn(executor as never, "resolveEngine").mockImplementation((async (
    id: string
  ) => ({
    bin: `/fixture/${id}`,
    installed: state.installed,
    version: state.installed ? "2.0.0" : null,
  })) as never);
  try {
    for (const handlers of [
      engineHandlers({ engines: port } as never),
      enrolledEngineCalls(executor),
    ]) {
      for (const op of ENGINE_HOST_CALLS)
        expect(handlers[op], op).toBeTypeOf("function");
      for (const engine of PLUGIN_ENGINES) {
        for (const type of [
          "plugin_status",
          "plugin_install",
          "plugin_update",
        ]) {
          expect(
            isEngineOperation({ type, engine, plugin: PLUGIN_ID }),
            `${engine}/${type} HTTP guard`
          ).toBe(true);
        }
        const status = await handlers["engine.plugin.status"]!(
          { engine, plugin: PLUGIN_ID },
          {} as never
        );
        expect(status).toMatchObject({
          agentType: engine,
          installed: true,
          skillCount: 3,
        });
        for (const action of ["install", "update"] as const) {
          expect(
            await handlers["engine.plugin.apply"]!(
              {
                engine,
                plugin: PLUGIN_ID,
                action,
                requestId: `plugin-${engine}-${action}`,
              },
              {} as never
            )
          ).toMatchObject({ agentType: engine, error: null, skillCount: 3 });
        }
      }
      state.installed = false;
      const missing = await handlers["engine.list"]!(
        { refresh: true },
        {} as never
      );
      state.installed = true;
      const installed = await handlers["engine.list"]!(
        { refresh: true },
        {} as never
      );
      for (const id of ACP_ENGINE_IDS) {
        const row = installed.entries.find((row) => row.id === id)!;
        const absent = missing.entries.find((row) => row.id === id)!;
        expect(absent.actions, id).toContain("install");
        expect(row.actions, id).toContain("update");
        expect(row.version, id).toBe("2.0.0");
        for (const action of ["login", "login_cancel", "signIn"] as const) {
          if (ENGINE_OPERATION_SUPPORT[id][action] !== true) {
            expect(row.unsupported?.[action], `${id}/${action}`).toBeTruthy();
          } else if (action === "signIn") expect(row.signedIn, id).toBe(true);
          else {
            expect(row.actions, id).toContain(action);
            const login = await handlers["engine.login.start"]!(
              { engine: id, restart: false, requestId: id },
              {} as never
            );
            expect(
              (
                await handlers["engine.login.cancel"]!(
                  { loginId: login.id },
                  {} as never
                )
              ).status
            ).toBe("cancelled");
          }
        }
        expect(
          (await handlers["engine.models"]!({ engine: id }, {} as never)).models
            .length,
          id
        ).toBeGreaterThan(0);
        expect(
          (
            await handlers["engine.update.inspect"]!(
              { engine: id, action: "install" },
              {} as never
            )
          ).run,
          id
        ).toBeTruthy();
      }
    }
    expect(defaultEngineInstall("antigravity")).toEqual({
      executable: "/bin/bash",
      args: [
        "-o",
        "pipefail",
        "-c",
        "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      ],
    });
  } finally {
    executor.close();
    port.close();
  }
});

it.each([{ runnerId: "local" } as const, { runnerId: "ubu" } as const])(
  "reads live inventory after mutations on $runnerId",
  async (scope) => {
    const { EngineManager } =
      await import("../../../packages/runner-host/src/agents/remote/engine-manager.js");
    const { scopedEngineCalls } =
      await import("../../../packages/runner-host/src/runners/local.js");
    const stale = [{ id: "antigravity", installed: false }];
    const fresh = [
      { id: "antigravity", installed: true, version: "1.5.0", signedIn: true },
    ];
    const call = vi.fn(async () => ({ entries: fresh }));
    const calls = scopedEngineCalls(
      { call, settings: localRunnerSettings } as never,
      {
        engineInventorySnapshot: () => stale as never,
        callEngine: call as never,
      },
      scope
    );
    const manager = new EngineManager({
      ...hostEnginePorts,
      engineActions: { calls: () => calls },
    } as never);
    expect(await manager.inventory(scope)).toEqual(fresh);
    if (scope.runnerId === "local")
      expect(call).toHaveBeenCalledWith("engine.list", { refresh: true });
    else
      expect(call).toHaveBeenCalledWith("ubu", "engine.list", {
        refresh: true,
      });
  }
);

it.each(["builtin-fixture", "enrolled-fixture"])(
  "retains the snapshot and returns the same unavailable error on explicit refresh for %s",
  async (runnerId) => {
    const { EngineManager } =
      await import("../../../packages/runner-host/src/agents/remote/engine-manager.js");
    const { RunnerSnapshots } =
      await import("../../../packages/runner-host/src/runners/snapshots.js");
    const { RunnerCallError } =
      await import("@dispatch/runner-protocol/contract");
    const snapshots = new RunnerSnapshots(null);
    const entries = [
      { id: "claude", installed: true, version: "1", actions: [] },
    ];
    snapshots.set(runnerId, "engines", entries);
    const call = vi.fn(async () => {
      throw new RunnerCallError({
        code: "unavailable",
        message: "The runner is unavailable.",
      });
    });
    const manager = new EngineManager({
      ...hostEnginePorts,
      snapshots,
      engineActions: { calls: () => ({ call }) },
    } as never);
    // Opening the screen reads durable values without contacting the runner.
    expect(await manager.inventory({ runnerId })).toEqual(entries);
    expect(call).not.toHaveBeenCalled();
    expect(await manager.rpc({ runnerId }, { type: "status" })).toEqual({
      ok: false,
      error: "The runner is unavailable.",
    });
    expect(await manager.inventory({ runnerId })).toEqual(entries);
    expect(snapshots.get(runnerId, "engines")).toEqual(entries);
  }
);
