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
      ready: { frozen },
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
