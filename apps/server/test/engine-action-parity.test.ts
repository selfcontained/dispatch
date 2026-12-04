import { expect, it, vi } from "vitest";
import { createTestEngineManager } from "./helpers/runner-host-public.js";

it.each(["plugin_status", "plugin_install", "plugin_update"] as const)(
  "projects the app plugin port through public host composition: %s",
  async (type) => {
    const call = vi.fn(async () => ({
      installed: true,
      enabled: true,
      currentVersion: null,
      latestVersion: null,
      updateAvailable: false,
      ranCommands: [],
      probeFailed: false,
      error: null,
    }));
    const manager = createTestEngineManager({
      engineActions: {
        calls: () => ({ call }) as never,
        models: () => ({ defaultModel: null, models: [] }),
        usage: () => {
          throw new Error("unused");
        },
        updates: () => {
          throw new Error("unused");
        },
      },
    });
    expect(
      await manager.rpc(
        { runnerId: "fixture" },
        { type, engine: "codex", plugin: "fixture" }
      )
    ).toMatchObject({
      ok: true,
      capability: {
        type: "plugin_status",
        status: {
          agentType: "codex",
          installed: true,
          enabled: true,
          currentVersion: null,
          latestVersion: null,
          updateAvailable: false,
          actions: ["update"],
        },
      },
    });
    expect(call).toHaveBeenCalledOnce();
  }
);
