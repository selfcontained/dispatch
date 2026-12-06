import {
  applied,
  operationOutcome,
  type OpName,
  RunnerCallError,
} from "@dispatch/runner-protocol/contract";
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
const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "engine-port-fixture-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  vi.useRealTimers();
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const request = (requestId: string, timeoutMs = 1000) => ({
  requestId,
  command: { executable: "/usr/bin/true", args: [] },
  timeoutMs,
});
import { EngineUpdateHost } from "../src/workload/agents/engine-updates.js";

function fixture() {
  const command = vi.fn();
  const host = new EngineUpdateHost((observer) => async () => {
    await observer?.spawned?.(12345);
    command();
    observer?.output?.("fixture progress");
    return { exitCode: 0, stdout: "fixture progress", stderr: "" };
  });
  const call = vi.fn(async (op: string, request: never) => {
    return operationOutcome(op as OpName, async () => {
      switch (op) {
        case "engine.update.spawn":
          return host.spawn(request);
        case "engine.update.release":
          return host.release(request);
        case "engine.operation":
          return host.operation(request);
        default:
          throw new Error(`Unexpected fixture operation ${op}`);
      }
    }) as never;
  });
  return { host, command, call };
}
it("starts no command before durable PID acknowledgement, and replays the same spawn", async () => {
  const { host, command } = fixture();
  const request = {
    requestId: "fixture",
    command: { executable: "/fixture/npm", args: ["update"] },
    timeoutMs: 1000,
  };
  expect(await host.spawn(request)).toEqual({
    operationId: "fixture",
    pid: 12345,
  });
  expect(await host.spawn(request)).toEqual({
    operationId: "fixture",
    pid: 12345,
  });
  expect(command).not.toHaveBeenCalled();
  await host.release({ operationId: "fixture" });
  await vi.waitFor(() => expect(command).toHaveBeenCalledOnce());
  expect(await host.operation({ operationId: "fixture" })).toEqual({
    type: "operation_state",
    operationId: "fixture",
    pid: 12345,
    running: false,
    output: "fixture progress",
    outputOffset: 16,
    result: { exitCode: 0, stdout: "fixture progress", stderr: "" },
  });
});
it("expires heavy results by age but never spawns a late duplicate", async () => {
  vi.useFakeTimers();
  const command = vi.fn();
  const host = new EngineUpdateHost(
    (observer) => async () => {
      await observer?.spawned?.(12345);
      command();
      observer?.output?.("x".repeat(64_000));
      return { exitCode: 0, stdout: "x".repeat(32_000), stderr: "" };
    },
    { retentionMs: 100, now: Date.now }
  );
  for (let i = 0; i < 200; i++) {
    await host.spawn(request(String(i)));
    await host.release({ operationId: String(i) });
  }
  // A normal reconnect can still read a completed result.
  expect(await host.operation({ operationId: "199" })).toMatchObject({
    running: false,
    result: { exitCode: 0 },
  });
  await vi.advanceTimersByTimeAsync(101);
  const retained = host as unknown as {
    operations: Map<string, unknown>;
    tombstones: Map<string, string>;
  };
  expect(retained.operations.size).toBe(0);
  expect(retained.tombstones.size).toBe(200);
  expect(new Set(retained.tombstones.values())).toEqual(new Set(["completed"]));
  await expect(host.spawn(request("0"))).rejects.toMatchObject({
    code: "unknown_outcome",
  });
  await expect(host.operation({ operationId: "199" })).rejects.toMatchObject({
    code: "unknown_outcome",
  });
  await expect(host.release({ operationId: "199" })).rejects.toMatchObject({
    code: "unknown_outcome",
  });
  expect(command).toHaveBeenCalledTimes(200);
  host.close();
});
it("logs loudly at the id safety ceiling and retains every existing id", async () => {
  const command = vi.fn(),
    log = vi.fn();
  const host = new EngineUpdateHost(
    (observer) => async () => {
      await observer?.spawned?.(12345);
      command();
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    { maxRequestIds: 2, log }
  );
  for (const id of ["a", "b"]) {
    await host.spawn(request(id));
    await host.release({ operationId: id });
  }
  await expect(host.spawn(request("c"))).rejects.toMatchObject({
    code: "busy",
  });
  await expect(host.spawn(request("d"))).rejects.toMatchObject({
    code: "busy",
  });
  expect(log).toHaveBeenCalledOnce();
  expect(log.mock.calls[0][0]).toContain("2 request-id safety ceiling");
  await host.spawn(request("a"));
  expect(command).toHaveBeenCalledTimes(2);
  host.close();
});
it.each(["timeout", "shutdown"])(
  "an unreleased gate becomes terminal after %s without running",
  async (kind) => {
    vi.useFakeTimers();
    const command = vi.fn();
    const host = new EngineUpdateHost(
      (observer) => async (_bin, _args, options) => {
        const timer = setTimeout(
          () => observer?.closed?.(),
          options?.timeoutMs
        );
        try {
          await observer?.spawned?.(12345);
          command();
          return { exitCode: 0, stdout: "", stderr: "" };
        } finally {
          clearTimeout(timer);
        }
      }
    );
    const { operationId } = await host.spawn(request(kind, 100));
    if (kind === "shutdown") host.close();
    await vi.advanceTimersByTimeAsync(kind === "timeout" ? 100 : 0);
    expect(await host.operation({ operationId })).toMatchObject({
      running: false,
      error: expect.stringContaining("never released; command did not run"),
    });
    await host.release({ operationId });
    expect(command).not.toHaveBeenCalled();
    host.close();
  }
);
