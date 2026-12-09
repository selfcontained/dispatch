import { describe, expect, it, vi } from "vitest";
import type { EngineActionEvent } from "@dispatch/shared";

import {
  engineActionEventFromOperation,
  observeModelUpdates,
  type EngineOperationStore,
  type EngineUpdateOperation,
} from "../src/agents/engine-update-operations.js";
import { executeEngineOperation } from "../src/routes/engine-management.js";
import type { EngineManager } from "../src/runners/host.js";
import type { UiEvent } from "../src/server/ui-events.js";

function makeManager(rpcResult: unknown): EngineManager {
  return {
    rpc: vi.fn(async () => rpcResult),
  } as unknown as EngineManager;
}

describe("engine_action.changed UI events", () => {
  it("publishes running then done for plugin_install", async () => {
    const events: UiEvent[] = [];
    const manager = makeManager({
      ok: true,
      capability: {
        type: "plugin_status",
        status: { installed: true, enabled: true },
      },
    });

    await executeEngineOperation(
      manager,
      {
        scope: { runnerId: "rnr-1" },
        operation: {
          type: "plugin_install",
          engine: "claude",
          plugin: "dispatch@dispatch",
        },
      },
      async () => ["claude"],
      (event) => events.push(event)
    );

    expect(events).toEqual([
      {
        type: "engine_action.changed",
        runnerId: "rnr-1",
        engine: "claude",
        action: "plugin_install",
        phase: "running",
        label: "Installing plugin…",
      },
      {
        type: "engine_action.changed",
        runnerId: "rnr-1",
        engine: "claude",
        action: "plugin_install",
        phase: "done",
        label: "Plugin installed",
      },
    ]);
  });

  it("publishes running then failed when plugin_update returns an error ack", async () => {
    const events: UiEvent[] = [];
    const manager = makeManager({
      ok: false,
      error: "npm timed out",
    });

    await executeEngineOperation(
      manager,
      {
        scope: { runnerId: "rnr-1" },
        operation: {
          type: "plugin_update",
          engine: "codex",
          plugin: "dispatch@dispatch",
        },
      },
      async () => ["codex"],
      (event) => events.push(event)
    );

    expect(events).toEqual([
      {
        type: "engine_action.changed",
        runnerId: "rnr-1",
        engine: "codex",
        action: "plugin_update",
        phase: "running",
        label: "Updating plugin…",
      },
      {
        type: "engine_action.changed",
        runnerId: "rnr-1",
        engine: "codex",
        action: "plugin_update",
        phase: "failed",
        label: "Couldn’t update plugin",
        error: "npm timed out",
      },
    ]);
  });

  it("publishes starting then failed when engine install ack fails", async () => {
    const events: UiEvent[] = [];
    const manager = makeManager({
      ok: false,
      error: "Unsupported installer",
    });

    await executeEngineOperation(
      manager,
      {
        scope: { runnerId: "rnr-1" },
        operation: { type: "install", engine: "codex" },
      },
      undefined,
      (event) => events.push(event)
    );

    expect(events).toEqual([
      {
        type: "engine_action.changed",
        runnerId: "rnr-1",
        engine: "codex",
        action: "install",
        phase: "starting",
        label: "Starting install…",
        step: 0,
        totalSteps: 4,
      },
      {
        type: "engine_action.changed",
        runnerId: "rnr-1",
        engine: "codex",
        action: "install",
        phase: "failed",
        label: "Install failed",
        error: "Unsupported installer",
      },
    ]);
  });

  it("emits operation transitions from observeModelUpdates", async () => {
    let stored: Record<string, EngineUpdateOperation> = {};
    const baseStore: EngineOperationStore = {
      async exclusive(work) {
        return work(stored);
      },
    };
    const transitioned: EngineActionEvent[] = [];
    const observed = observeModelUpdates(
      baseStore,
      () => {},
      () => {},
      (op) => transitioned.push(engineActionEventFromOperation("rnr-1", op))
    );

    const baseOp: EngineUpdateOperation = {
      id: "op-1",
      engineId: "codex",
      action: "install",
      status: "running",
      phase: "updating",
      message: "Installing",
      output: "",
      startedAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:01.000Z",
      finishedAt: null,
      retryBlocked: true,
    };

    await observed.exclusive(async (records) => {
      records.codex = { ...baseOp };
    });
    await observed.exclusive(async (records) => {
      records.codex = {
        ...baseOp,
        status: "succeeded",
        phase: "complete",
        finishedAt: "2026-12-09T00:00:05.000Z",
      };
    });

    expect(transitioned).toEqual([
      {
        type: "engine_action.changed",
        runnerId: "rnr-1",
        engine: "codex",
        action: "install",
        phase: "running",
        label: "Running the installer…",
        step: 2,
        totalSteps: 4,
      },
      {
        type: "engine_action.changed",
        runnerId: "rnr-1",
        engine: "codex",
        action: "install",
        phase: "done",
        label: "Installed",
        step: 4,
        totalSteps: 4,
      },
    ]);
  });
});
