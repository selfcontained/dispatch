import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  runnerDirectory,
  sessionRunnerDirectory,
} from "../src/runners/directory.js";
import { runnerIdentities } from "../src/runners/identity.js";
import {
  controllerPlacement,
  placementForRunner,
} from "../src/runners/placement.js";
import { openRunnerStartupWindow } from "../src/runners/startup-window.js";

const original = runnerIdentities.current;
afterEach(async () => {
  openRunnerStartupWindow(0, 0);
  await runnerIdentities.load({
    query: async () => ({
      rows: original.runners.map((row) => ({
        id: row.id,
        name: row.name,
        built_in: row.builtIn,
        revoked_at: null,
        default_runner_id: original.defaultRunnerId,
      })),
    }),
  } as never);
});

function readyChild() {
  return {
    describe: () => ({}),
    connection: { state: "ready", epoch: 1, onChange: () => () => {} },
    call: vi.fn(async () => ({ healthy: true })),
    open: vi.fn(),
    openStream: vi.fn(),
  } as never as {
    call: ReturnType<typeof vi.fn>;
  };
}

it("a call made before the starting runner is up waits for it and succeeds", async () => {
  openRunnerStartupWindow();
  let child: ReturnType<typeof readyChild> | undefined;
  const runner = runnerDirectory({ child: () => child as never }).for(
    controllerPlacement()
  );
  setTimeout(() => (child = readyChild()), 150);
  const started = Date.now();
  await expect(runner.call("runner.health", {})).resolves.toEqual({
    healthy: true,
  });
  expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  expect(child!.call).toHaveBeenCalledOnce();
});

it("a session call before the starting runner is up waits for it too", async () => {
  openRunnerStartupWindow();
  let child: ReturnType<typeof readyChild> | undefined;
  const runner = sessionRunnerDirectory(
    { child: () => child as never },
    { timeoutMs: 1000, pollMs: 10 }
  ).for(controllerPlacement());
  setTimeout(() => (child = readyChild()), 100);
  await runner.call("session.stop", { session: "s" } as never);
  expect(child!.call).toHaveBeenCalledWith(
    "session.stop",
    { session: "s" },
    expect.objectContaining({ wait: false })
  );
});

it("a runner that never arrives gives the typed unavailable error after the bound", async () => {
  openRunnerStartupWindow(Date.now(), 200);
  const runner = runnerDirectory({ child: () => undefined }).for(
    controllerPlacement()
  );
  const started = Date.now();
  const error = await runner.call("runner.health", {}).catch((e) => e);
  expect(error).toBeInstanceOf(RunnerCallError);
  expect(error.code).toBe("unavailable");
  expect(Date.now() - started).toBeGreaterThanOrEqual(190);
});

it("outside startup, and for runners Dispatch does not know, nothing waits", async () => {
  const local = runnerDirectory({ child: () => undefined }).for(
    controllerPlacement()
  );
  let started = Date.now();
  await expect(local.call("runner.health", {})).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(Date.now() - started).toBeLessThan(50);

  openRunnerStartupWindow();
  // A directory with no carrier for the runner: nothing can arrive.
  const uncarried = runnerDirectory({}).for(controllerPlacement());
  started = Date.now();
  await expect(uncarried.call("runner.health", {})).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(Date.now() - started).toBeLessThan(50);
  const unknown = runnerDirectory({}).for(placementForRunner("not-enrolled"));
  started = Date.now();
  await expect(unknown.call("runner.health", {})).rejects.toBeInstanceOf(
    RunnerCallError
  );
  expect(Date.now() - started).toBeLessThan(50);
});

it("calls through one waiting runner keep one adapter, so a release stays on the observed connection", async () => {
  await runnerIdentities.load({
    query: async () => ({
      rows: [
        {
          id: "local",
          name: "Local",
          built_in: true,
          revoked_at: null,
          default_runner_id: "local",
        },
        {
          id: "r1",
          name: "r1",
          built_in: false,
          revoked_at: null,
          default_runner_id: "local",
        },
      ],
    }),
  } as never);
  openRunnerStartupWindow();
  let epoch: number | undefined;
  const call = vi.fn(async () => ({}));
  const runner = runnerDirectory({
    remote: {
      connectionEpoch: () => epoch,
      runnerDescriptions: () => [],
      call,
    } as never,
  }).for(placementForRunner("r1"));
  setTimeout(() => (epoch = 1), 50);
  await runner.call("workspace.release", {} as never);
  epoch = 2; // The runner reconnected after the first archive step.
  await runner.call("workspace.release", {} as never);
  expect(call.mock.calls.map((args) => (args as unknown[])[4])).toEqual([1, 1]);
});
