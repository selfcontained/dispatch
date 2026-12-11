import { describe, expect, it, vi } from "vitest";
import type { EngineCalls } from "@dispatch/runner-host";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import { runnerPluginChecker } from "../src/routes/plugin.js";
const status = {
  agentType: "codex" as const,
  installed: true,
  enabled: false,
  currentVersion: "1.0.0",
  latestVersion: "2.0.0",
  updateAvailable: true,
  detectionError: "Fixture probe failure with detail.",
  manualCommand: "runner-provided plugin command",
};

describe("app plugin projection", () => {
  it("preserves every plugin failure field while stripping runner actions", async () => {
    const result = {
      status,
      ranCommands: ["plugin marketplace upgrade dispatch --json"],
      error: "Failed to refresh the dispatch marketplace.",
      probeFailed: true,
    };
    const call = vi.fn(async (op: string) =>
      op === "engine.plugin.status"
        ? { ...status, actions: ["update"] }
        : {
            ...status,
            ranCommands: result.ranCommands,
            error: result.error,
            probeFailed: result.probeFailed,
            actions: ["update"],
          }
    );
    const checker = runnerPluginChecker({ call } as unknown as EngineCalls);
    expect(await checker.getStatus("codex", { forceRefresh: true })).toEqual(
      status
    );
    expect(await checker.update("codex")).toEqual(result);
    expect(await checker.install("codex")).toEqual(result);
    expect(call.mock.calls.map(([op]) => op)).toEqual([
      "engine.plugin.status",
      "engine.plugin.apply",
      "engine.plugin.apply",
    ]);
  });
  it("keeps runner loss visible instead of reporting a local plugin result", async () => {
    const call = vi.fn(async () => {
      throw new RunnerCallError({
        code: "unavailable",
        message: "Fixture disconnected",
      });
    });
    await expect(
      runnerPluginChecker({ call } as unknown as EngineCalls).install("codex")
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(call).toHaveBeenCalledOnce();
  });
});

it.each([undefined, null, 42, "", " ", "a".repeat(2049), "cmd\0bad"])(
  "omits malformed or absent manual command %j",
  async (manualCommand) => {
    const call = vi.fn(async () => ({ ...status, manualCommand }));
    const result = await runnerPluginChecker({
      call,
    } as unknown as EngineCalls).getStatus("codex");
    expect(result).not.toHaveProperty("manualCommand");
  }
);
