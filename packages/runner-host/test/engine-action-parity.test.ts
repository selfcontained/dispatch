import { expect, it, vi } from "vitest";
import { hostEnginePorts } from "./helpers/engine-ports.js";
import { localRunnerSettings } from "../src/runners/settings-namespace.js";
it.each([{ runnerId: "local" } as const, { runnerId: "ubu" } as const])(
  "reads live inventory after mutations on $runnerId",
  async (scope) => {
    const { EngineManager } =
      await import("../src/agents/remote/engine-manager.js");
    const { scopedEngineCalls } = await import("../src/runners/local.js");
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
      await import("../src/agents/remote/engine-manager.js");
    const { RunnerSnapshots } = await import("../src/runners/snapshots.js");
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
