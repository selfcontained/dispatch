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
import { localEngineCalls } from "../../runner-host/src/runners/local.js";
import { startTestLocalRunner } from "./helpers/local-runner-child.js";
const fencedMutations = [
  [
    "engine.quota.reset",
    "quotaReset",
    { engine: "codex", account: "", requestId: "fixture" },
  ],
  [
    "engine.update.spawn",
    "updateSpawn",
    {
      requestId: "fixture",
      command: { executable: "/fixture/never-run", args: [] },
      timeoutMs: 1000,
    },
  ],
  ["engine.update.release", "updateRelease", { operationId: "fixture" }],
  [
    "engine.plugin.apply",
    "pluginApply",
    {
      engine: "codex",
      plugin: "dispatch@dispatch",
      action: "install",
      requestId: "fixture",
    },
  ],
] as const;
it("never retries a possibly delivered local spawn in a restarted or fallback host", async () => {
  const state = root();
  const crash = path.join(state, "crash-after-spawn");
  writeFileSync(crash, "");
  const runner = startTestLocalRunner(state, {
    env: { HOME: state, RUNNER_DIE_AFTER_ENGINE_SPAWN: crash },
  });
  try {
    await runner.ready();
    await runner.session.call("runner.health", {});
    const calls = localEngineCalls(() => runner.session);
    await expect(
      calls.call("engine.update.spawn", request("lost-ack", 20)).then(applied)
    ).rejects.toMatchObject({
      code: "unknown_outcome",
    });
    await runner.ready(1);
    expect(runner.pids).toHaveLength(2);
    await expect(
      runner.session.call("engine.operation", { operationId: "lost-ack" })
    ).rejects.toMatchObject({ code: "not_found" });
  } finally {
    await runner.stop();
  }
});
it.each(fencedMutations)(
  "a child fence on %s never reaches the fallback host",
  async (op, method, input) => {
    const call = vi.fn(async () => {
      throw new RunnerCallError({ code: "fenced", message: "fixture frozen" });
    });

    const calls = localEngineCalls(
      () => ({ connection: { state: "ready" }, call }) as never
    );
    await expect(
      calls.call(op, input as never).then(applied)
    ).rejects.toMatchObject({
      code: "fenced",
    });
    expect(call).toHaveBeenCalledWith(op, input, { wait: false });
  }
);
it.each(fencedMutations)(
  "a disconnected child reports unavailable for %s",
  async (op, _method, input) => {
    await expect(
      localEngineCalls(() => undefined)
        .call(op, input as never)
        .then(applied)
    ).rejects.toMatchObject({ code: "unavailable" });
  }
);
it("model discovery preserves a child fence and reports an absent child", async () => {
  const call = vi.fn(async () => {
    throw new RunnerCallError({ code: "fenced", message: "fixture frozen" });
  });
  await expect(
    localEngineCalls(() => ({ call }) as never).call("engine.models", {
      engine: "codex",
    })
  ).rejects.toMatchObject({ code: "fenced" });
  expect(call).toHaveBeenCalledTimes(1);
  await expect(
    localEngineCalls(() => undefined).call("engine.models", { engine: "codex" })
  ).rejects.toMatchObject({ code: "unavailable" });
});
it("records one fake provider act when a real child loses its reset reply", async () => {
  const state = root(),
    log = path.join(state, "spends"),
    crash = path.join(state, "crash");
  writeFileSync(crash, "");
  const runner = startTestLocalRunner(state, {
    env: {
      HOME: state,
      RUNNER_FIXTURE_RESET_LOG: log,
      RUNNER_DIE_AFTER_RESET: crash,
    },
  });
  try {
    await runner.ready();
    await runner.session.call("runner.health", {});
    const key = "a8b3cda6-7890-4a17-a031-9affc78a1eba";
    await expect(
      localEngineCalls(() => runner.session)
        .call("engine.quota.reset", {
          engine: "codex",
          account: "",
          requestId: key,
        })
        .then(applied)
    ).rejects.toMatchObject({ code: "unknown_outcome" });
    await runner.ready(1);
    expect(runner.pids).toHaveLength(2);
    expect(readFileSync(log, "utf8")).toBe(key + "\n");
  } finally {
    await runner.stop();
  }
});
