import {
  applied,
  operationOutcome,
  type OpName,
  RunnerCallError,
} from "@dispatch/runner-protocol/contract";

import { createRunnerUsage } from "../src/agents/codex-reset.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { startPublicRunner } from "./helpers/public-runner.js";

const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dispatch-update-retention-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  vi.useRealTimers();
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

import {
  EngineUpdateOperations,
  type EngineOperationStore,
  engineUpdatePort,
} from "./helpers/engine-update-coordinator.js";
import type { EngineCalls } from "@dispatch/runner-host";

function fixture() {
  const command = vi.fn();
  const call = vi.fn(async (op: string, request: { abort?: boolean }) =>
    operationOutcome(op as OpName, async () => {
      if (op === "engine.update.spawn")
        return { operationId: "fixture", pid: 12345 };
      if (op === "engine.update.release") {
        if (!request.abort) command();
        return {};
      }
      if (op === "engine.operation")
        return {
          type: "operation_state",
          operationId: "fixture",
          pid: 12345,
          running: false,
          output: "fixture progress",
          outputOffset: 16,
          result: { exitCode: 0, stdout: "fixture progress", stderr: "" },
        };
      throw new Error(op);
    })
  );
  return { command, calls: { call } as unknown as EngineCalls, call };
}
describe("runner gated update execution", () => {
  it("the coordinator adapter persists PID before releasing the gate", async () => {
    const { calls, command, call } = fixture();
    const spawned = vi.fn(async () => {
      expect(command).not.toHaveBeenCalled();
      expect(call.mock.calls.map(([op]) => op)).toEqual([
        "engine.update.spawn",
      ]);
    });
    const output = vi.fn();
    const result = await engineUpdatePort(calls).runner({ spawned, output })(
      "/fixture/npm",
      ["update"]
    );
    expect(spawned).toHaveBeenCalledExactlyOnceWith(12345);
    expect(result).toEqual({
      exitCode: 0,
      stdout: "fixture progress",
      stderr: "",
    });
    expect(output).toHaveBeenCalledExactlyOnceWith("fixture progress");
  });
  it("failed PID persistence aborts the gate without running the command", async () => {
    const { calls, command, call } = fixture();
    await expect(
      engineUpdatePort(calls).runner({
        spawned: async () => {
          throw new Error("Fixture DB unavailable");
        },
      })("/fixture/npm", [])
    ).rejects.toThrow("Fixture DB unavailable");
    expect(command).not.toHaveBeenCalled();
    expect(call).toHaveBeenLastCalledWith("engine.update.release", {
      operationId: "fixture",
      abort: true,
    });
  });
  it("an unreachable runner cannot clear the uncertain-outcome fence", async () => {
    const calls = {
      call: vi.fn(async () => {
        throw new RunnerCallError({
          code: "unavailable",
          message: "Fixture offline",
        });
      }),
    } as unknown as EngineCalls;
    expect(await engineUpdatePort(calls).processExists(12345)).toBe(true);
  });
  it("keeps main's unknown-outcome status and blocking after execution transport loss", async () => {
    let records = {};
    const store: EngineOperationStore = {
      exclusive: async (work) => work(records),
    };
    const manager = new EngineUpdateOperations(store, {
      prepare: async () => ({
        realPath: "/fixture/codex",
        source: "npm",
        canUpdate: true,
        reason: "Fixture verified",
        command: "fixture",
        latestKey: "unknown:fixture",
        target: "/fixture",
        run: { executable: "/fixture/npm", args: [] },
      }),
      verify: async () => "1.0.0",
      processExists: async () => true,
      runner: (observer) => async () => {
        await observer.spawned?.(12345);
        throw new RunnerCallError({
          code: "unavailable",
          message: "Fixture runner disconnected after release",
        });
      },
    });
    await manager.start("codex", {});
    await vi.waitFor(async () =>
      expect((await manager.read()).codex).toMatchObject({
        status: "interrupted",
        phase: "updating",
        retryBlocked: true,
        message:
          "Server continuity was lost. The update outcome is unknown; verify the installed version before retrying.",
      })
    );
    await expect(manager.start("codex", {})).rejects.toThrow(
      "prior outcome is uncertain"
    );
  });
  it("reports progress while release is pending and holds it until execution ends", async () => {
    let finish!: () => void;
    const completion = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let finished = false;
    void completion.then(() => {
      finished = true;
    });
    const calls = {
      call: async (op: string) =>
        operationOutcome(op as OpName, async () => {
          if (op === "engine.update.spawn")
            return { operationId: "fixture", pid: 23456 };
          if (op === "engine.update.release") {
            await completion;
            return {};
          }
          if (op === "engine.operation")
            return {
              type: "operation_state",
              operationId: "fixture",
              pid: 23456,
              running: !finished,
              output: "fixture working",
              outputOffset: 15,
              ...(finished
                ? {
                    result: {
                      exitCode: 0,
                      stdout: "fixture working",
                      stderr: "",
                    },
                  }
                : {}),
            };
          throw new Error(op);
        }),
    } as EngineCalls;
    const output = vi.fn();
    let completed = false;
    const result = engineUpdatePort(calls)
      .runner({ spawned: async () => {}, output })("/fixture/npm", [])
      .then((value) => {
        completed = true;
        return value;
      });
    await vi.waitFor(() =>
      expect(output).toHaveBeenCalledWith("fixture working")
    );
    expect(completed).toBe(false);
    finish();
    expect((await result).exitCode).toBe(0);
  });
  it("never sends the coordinator PID to the workload runner during recovery", async () => {
    let records = {};
    const store: EngineOperationStore = {
      exclusive: async (work) => work(records),
    };
    await store.exclusive(async (rows) => {
      rows.codex = {
        id: "old",
        engineId: "codex",
        status: "running",
        phase: "updating",
        message: "fixture",
        output: "",
        startedAt: "fixture",
        updatedAt: "fixture",
        finishedAt: null,
        retryBlocked: true,
        owner: "old-coordinator",
        ownerPid: 65432,
        childPid: 12345,
        spawnGated: true,
        target: "fixture",
      };
    });
    const owner = vi.fn(() => false),
      child = vi.fn(async () => false);
    const manager = new EngineUpdateOperations(store, {
      mayExist: owner,
      processExists: child,
    });
    expect((await manager.read()).codex).toMatchObject({
      status: "interrupted",
      retryBlocked: false,
    });
    expect(owner).toHaveBeenCalledExactlyOnceWith(65432);
    expect(child).toHaveBeenCalledExactlyOnceWith(
      process.platform === "win32" ? 12345 : -12345
    );
  });
});

describe("engine update host lifetime", () => {
  it("the real local child settles a timed-out gate through the same engine port", async () => {
    const state = root();
    const marker = path.join(state, "ran");
    const runner = await startPublicRunner({
      env: { HOME: state, PATH: process.env.PATH! },
    });
    try {
      const { operationId } = applied(
        await runner.engines.call("engine.update.spawn", {
          requestId: "local-timeout",
          command: {
            executable: "/bin/sh",
            args: ["-c", 'printf ran > "$1"', "fixture", marker],
          },
          timeoutMs: 20,
        })
      );
      await vi.waitFor(async () =>
        expect(
          await runner.engines.call("engine.operation", { operationId })
        ).toMatchObject({
          running: false,
          error: expect.stringContaining("never released; command did not run"),
        })
      );
      expect(existsSync(marker)).toBe(false);
    } finally {
      await runner.stop();
    }
  });

  it("the durable coordinator never replays a lost spawn acknowledgement after restart", async () => {
    let records = {};
    const store: EngineOperationStore = {
      exclusive: async (work) => work(records),
    };
    const call = vi.fn(async (_op: string, request: { abort?: boolean }) => {
      throw new RunnerCallError({
        code: "unknown_outcome",
        message: "Fixture lost spawn acknowledgement",
      });
    });
    const options = {
      ...engineUpdatePort({ call } as unknown as EngineCalls),
      verify: async () => "1.0.0",
      prepare: async () => ({
        realPath: "/fixture/codex",
        source: "npm" as const,
        canUpdate: true,
        reason: "fixture",
        command: "fixture",
        latestKey: "unknown:",
        target: "fixture",
        run: { executable: "/usr/bin/true", args: [] },
      }),
    };
    const first = new EngineUpdateOperations(store, options);
    await first.start("codex", {});
    await vi.waitFor(async () =>
      expect((await first.read()).codex).toMatchObject({
        status: "interrupted",
        message:
          "Server continuity was lost. The update outcome is unknown; verify the installed version before retrying.",
      })
    );
    const restarted = new EngineUpdateOperations(store, options);
    expect((await restarted.read()).codex?.status).toBe("interrupted");
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1][1]).toEqual(call.mock.calls[0][1]);
    expect(call.mock.calls[0][0]).toBe("engine.update.spawn");
  });

  it("expired results keep main's unknown outcome and recover only by probing", async () => {
    let records = {};
    const call = vi.fn(
      async (op: string, _request: unknown) =>
        operationOutcome(op as OpName, async () => {
          if (op === "engine.update.spawn")
            return { operationId: "fixture", pid: 12345 };
          if (op === "engine.update.release") return {};
          if (op === "engine.operation")
            throw new RunnerCallError({
              code: "unknown_outcome",
              message: "Fixture result expired",
            });
          if (op === "engine.update.probe")
            return { alive: [false], version: "2.0.0" };
          throw new Error(op);
        }) as never
    );
    const manager = new EngineUpdateOperations(
      { exclusive: async (work) => work(records) },
      {
        ...engineUpdatePort({ call } as unknown as EngineCalls),
        prepare: async () => ({
          realPath: "/fixture/codex",
          source: "npm",
          canUpdate: true,
          reason: "fixture",
          command: "fixture",
          latestKey: "unknown:",
          target: "fixture",
          run: { executable: "/usr/bin/true", args: [] },
        }),
      }
    );
    await manager.start("codex", {});
    await vi.waitFor(async () =>
      expect((await manager.read()).codex).toMatchObject({
        status: "interrupted",
        retryBlocked: false,
        message:
          "Server continuity was lost. The update outcome is unknown; verify the installed version before retrying.",
      })
    );
    expect(
      call.mock.calls.filter(([op]) => op === "engine.update.spawn")
    ).toHaveLength(1);
    expect(call.mock.calls).toContainEqual([
      "engine.update.probe",
      { pids: [12345], groups: true },
    ]);
  });
});

it("the app retains an ambiguous reset result without sending another act", async () => {
  const call = vi.fn(async (op: string) => {
    if (op === "engine.usage")
      return { checkedAt: "2026-12-04T00:00:00Z", providers: [] };
    throw new RunnerCallError({
      code: "unknown_outcome",
      message: "Fixture lost reset reply",
    });
  });
  const usage = createRunnerUsage({ call } as never),
    key = "a8b3cda6-7890-4a17-a031-9affc78a1eba";
  const result = await usage.redeemCodexReset(key);
  expect(result.error?.possiblyConsumed).toBe(true);
  expect(await usage.redeemCodexReset(key)).toEqual(result);
  expect(call).toHaveBeenCalledTimes(2);
  expect(call.mock.calls.map((args) => args[0])).toEqual([
    "engine.quota.reset",
    "engine.usage",
  ]);
});
