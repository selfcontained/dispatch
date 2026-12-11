import { join } from "node:path";
import { runnerRuntimeDirectory } from "@dispatch/runner-utils/shared/process/runner-runtime";
import { expect, it, describe, vi } from "vitest";
import {
  runnerIdFromWire,
  RunnerCallError,
} from "@dispatch/runner-protocol/contract";
import { LocalRunnerSession } from "../../runner-client/src/session/local-runner.js";
import type { LaunchedRunner } from "../../runner-client/src/launcher/index.js";
import { createLocalRunnerFence } from "../src/runners/local.js";
const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const session = () =>
  new LocalRunnerSession({
    description: {
      runnerId: runnerIdFromWire("local"),
      displayName: "Local",
      build: { version: "1.0.1" },
      protocol: 1,
      engines: [],
      capabilities: {},
    },
  });

describe("local runner fence", () => {
  const child = (frozen: boolean, fence = vi.fn(async () => {})) =>
    ({
      pid: 4242,
      ready: { frozen, socket: join(runnerRuntimeDirectory(), "fixture.sock") },
      fence,
    }) as unknown as LaunchedRunner;
  const health = (sessions: number, working = 0) => ({
    call: vi.fn(async () => ({
      version: "1.0.1",
      sessions,
      working,
      cpuPercent: null,
      memoryUsed: 1,
      memoryTotal: 2,
    })),
  });

  it("answers sessions only from a child that confirmed it is frozen", async () => {
    const running = child(false);
    const fence = createLocalRunnerFence({
      runner: health(0) as never,
      current: () => running,
      frozen: false,
      log: log(),
    });
    fence.ready(running);
    await expect(fence.frozenSessions()).rejects.toThrow(/not confirmed/);
    await fence.freeze();
    expect(running.fence).toHaveBeenCalledWith(true, expect.any(Number));
    expect(fence.wanted).toBe(true);
    await expect(fence.frozenSessions()).resolves.toBe(0);

    // A replacement child that did not start frozen is unknown.
    const replacement = child(false);
    const swapped = createLocalRunnerFence({
      runner: health(0) as never,
      current: () => replacement,
      frozen: true,
      log: log(),
    });
    swapped.ready(replacement);
    await expect(swapped.frozenSessions()).rejects.toThrow(/not confirmed/);
    // One that started frozen (probation, or a restart while frozen) is known.
    const startedFrozen = child(true);
    const probation = createLocalRunnerFence({
      runner: health(1) as never,
      current: () => startedFrozen,
      frozen: true,
      log: log(),
    });
    probation.ready(startedFrozen);
    await expect(probation.frozenSessions()).resolves.toBe(1);
    await expect(probation.frozenProof()).resolves.toEqual({
      sessions: 1,
      runtimeDirectory: runnerRuntimeDirectory(),
    });
  });

  it("a freeze without the child's answer, or with no child, rejects and keeps restarts frozen", async () => {
    const silent = child(
      false,
      vi.fn(async () => {
        throw new Error("did not answer");
      })
    );
    const fence = createLocalRunnerFence({
      runner: health(0) as never,
      current: () => silent,
      frozen: false,
      log: log(),
    });
    fence.ready(silent);
    await expect(fence.freeze()).rejects.toThrow(/did not answer/);
    await expect(fence.frozenSessions()).rejects.toThrow(/not confirmed/);
    expect(fence.wanted).toBe(true);

    const down = createLocalRunnerFence({
      runner: health(0) as never,
      current: () => null,
      frozen: false,
      log: log(),
    });
    await expect(down.freeze()).rejects.toThrow(/unavailable/);
    expect(down.wanted).toBe(true);
    await down.thaw();
    expect(down.wanted).toBe(false);
  });

  it("counts a session that cannot answer as unavailable, never idle", async () => {
    const unavailable = session();
    const fence = createLocalRunnerFence({
      runner: unavailable,
      current: () => null,
      frozen: false,
      log: log(),
    });
    expect(await fence.activity()).toBe("unavailable");
    const failing = {
      call: vi.fn(async () => {
        throw new RunnerCallError({ code: "timeout", message: "slow" });
      }),
    };
    expect(
      await createLocalRunnerFence({
        runner: failing as never,
        current: () => null,
        frozen: false,
        log: log(),
      }).activity()
    ).toBe("unavailable");
    expect(
      await createLocalRunnerFence({
        runner: health(0, 1) as never,
        current: () => null,
        frozen: false,
        log: log(),
      }).activity()
    ).toBe("busy");
    unavailable.close();
  });
});

it("rejects a different runtime directory and a child replaced during the fresh health answer", async () => {
  const child = {
    pid: 42,
    ready: { frozen: true, socket: "/unexpected/fixture.sock" },
    fence: vi.fn(),
  };
  let current: typeof child | null = child;
  const runner = { call: vi.fn(async () => ({ sessions: 0 })) };
  const fence = createLocalRunnerFence({
    runner: runner as never,
    current: () => current,
    frozen: true,
    log: log(),
  });
  fence.ready(child);
  await expect(fence.frozenProof()).rejects.toThrow(
    "different runtime directory"
  );
  child.ready.socket = join(runnerRuntimeDirectory(), "fixture.sock");
  runner.call.mockImplementationOnce(async () => {
    current = null;
    return { sessions: 0 };
  });
  await expect(fence.frozenProof()).rejects.toThrow(
    "changed while it was read"
  );
  await expect(fence.frozenProof()).rejects.toThrow("not confirmed frozen");
});

it("uses a fixed Linux runtime directory regardless of the helper or service temp environment", () => {
  expect(runnerRuntimeDirectory("linux", "/trial", 501)).toBe(
    "/tmp/runner-501"
  );
  expect(runnerRuntimeDirectory("linux", "/ordinary", 501)).toBe(
    "/tmp/runner-501"
  );
  expect(runnerRuntimeDirectory("darwin", "/var/folders/user/T/", 501)).toBe(
    "/var/folders/user/T/runner-501"
  );
});
