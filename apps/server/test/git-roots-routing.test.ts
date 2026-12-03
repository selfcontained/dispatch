import {
  pathFromWire,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { expect, it, vi } from "vitest";
import {
  RunnerCallError,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { createEnrolledCheckoutRunner } from "../../../packages/runner-host/src/runners/enrolled/checkout.js";
import { runnerDirectory } from "../../../packages/runner-host/src/runners/directory.js";
import { controllerPlacement } from "../../../packages/runner-host/src/runners/placement.js";
import type { RemoteRunnerService } from "../../../packages/runner-host/src/runners/enrolled/service.js";

it("asks a ready local child for the verbatim roots path", async () => {
  const call = vi.fn(async () => ({
    repositoryRoot: "/repo",
    checkoutRoot: "/repo",
  }));
  const child = { call, connection: { state: "ready" } } as unknown as Runner;
  const runner = runnerDirectory({ child: () => child }).for(
    controllerPlacement()
  );
  expect(
    await runner.call("git.roots", {
      target: { path: pathFromWire("~/verbatim") },
    })
  ).toEqual({
    repositoryRoot: "/repo",
    checkoutRoot: "/repo",
  });
  expect(call).toHaveBeenCalledExactlyOnceWith(
    "git.roots",
    { target: { path: pathFromWire("~/verbatim") } },
    { wait: false }
  );
});
it("does not substitute a local answer for a child's operation error", async () => {
  const error = new RunnerCallError({ code: "forbidden", message: "denied" });
  const call = vi.fn(async () => {
    throw error;
  });
  const child = { call, connection: { state: "ready" } } as unknown as Runner;
  await expect(
    runnerDirectory({ child: () => child })
      .for(controllerPlacement())
      .call("git.roots", { target: { path: pathFromWire("/path") } })
  ).rejects.toBe(error);
  expect(call).toHaveBeenCalledTimes(1);
});
it("uses the enrolled runner carrier without a session", async () => {
  const readRepositoryRoots = vi.fn(async () => ({
    repositoryRoot: null,
    checkoutRoot: null,
  }));
  const service = {
    call: readRepositoryRoots,
  } as unknown as RemoteRunnerService;
  const runner = createEnrolledCheckoutRunner(
    service,
    "test-runner",
    undefined,
    () => ({}) as never
  );
  expect(
    await runner.call("git.roots", {
      target: { path: pathFromWire("/runner/path") },
    })
  ).toEqual({
    repositoryRoot: null,
    checkoutRoot: null,
  });
  expect(readRepositoryRoots).toHaveBeenCalledExactlyOnceWith(
    "test-runner",
    "git.roots",
    {
      target: { path: pathFromWire("/runner/path") },
    },
    undefined,
    undefined
  );
});
it("does not fall back when the enrolled runner is unavailable", async () => {
  const runner = createEnrolledCheckoutRunner(
    undefined,
    "test-runner",
    undefined,
    () => ({}) as never
  );
  await expect(
    runner.call("git.roots", { target: { path: pathFromWire("/path") } })
  ).rejects.toMatchObject({ code: "unavailable" });
});
it.each(["starting", "unavailable"] as const)(
  "reports unavailable while the child is %s",
  async (state) => {
    // A child that is not connected answers a single attempt with
    // `unavailable` at once, as the local session does.
    const call = vi.fn(async () => {
      throw new RunnerCallError({
        code: "unavailable",
        message: "fixture transport",
      });
    });
    const child = { call, connection: { state } } as unknown as Runner;
    const runner = runnerDirectory({ child: () => child }).for(
      controllerPlacement()
    );
    await expect(
      runner.call("git.roots", {
        target: { path: pathFromWire("/missing/git-origin-fixture") },
      })
    ).rejects.toMatchObject({ code: "unavailable" });
    // One attempt, never waiting: that attempt dials a restarted child.
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![2]).toMatchObject({
      wait: false,
    });
  }
);
it.each(["unavailable", "unknown_outcome"] as const)(
  "preserves the child error %s without replay",
  async (code) => {
    const call = vi.fn(async () => {
      throw new RunnerCallError({ code, message: "lost child" });
    });
    const child = { call, connection: { state: "ready" } } as unknown as Runner;
    const runner = runnerDirectory({ child: () => child }).for(
      controllerPlacement()
    );
    await expect(
      runner.call("git.roots", {
        target: { path: pathFromWire("/missing/git-origin-fixture") },
      })
    ).rejects.toMatchObject({ code: code });
    expect(call).toHaveBeenCalledTimes(1);
  }
);

it.each(["unavailable", "unknown_outcome"] as const)(
  "preserves %s from a session roots call",
  async (code) => {
    const call = vi.fn(async () => {
      throw new RunnerCallError({ code, message: "lost binding probe" });
    });
    const child = {
      call,
      connection: { state: "ready", epoch: 1 },
    } as unknown as Runner;
    const actor = {
      id: "agt_roots_binding",
      cwd: "/missing/git-roots-fixture",
      worktreePath: null,
      workspacePath: null,
      placement: controllerPlacement(),
    };
    const runner = runnerDirectory({ child: () => child }, actor).for(
      controllerPlacement()
    );
    await expect(
      runner.call("git.roots", {
        target: { session: sessionFromWire(actor.id) },
      })
    ).rejects.toMatchObject({ code: code });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0]).toBe("git.roots");
    expect(call.mock.calls[0][2]).toMatchObject({
      wait: false,
    });
  }
);

it("manager roots use git.roots for an enrolled session and retain reply bytes", async () => {
  const { AgentManager } = await import("./helpers/agent-manager.js");
  const { placementForRunner } =
    await import("../../../packages/runner-host/src/runners/placement.js");
  const call = vi.fn(async () => ({
    checkoutRoot: "/runner/worktree",
    repositoryRoot: "/runner/repo",
  }));
  const result = await AgentManager.prototype.inspectCheckout.call(
    {
      checkoutReadRunners: () => ({
        local: undefined,
        remote: { call },
      }),
    } as never,
    {
      id: "roots-agent",
      cwd: "/runner/worktree",
      placement: placementForRunner("enrolled"),
      worktreePath: null,
      workspacePath: null,
    } as never,
    { kind: "roots" }
  );
  expect(JSON.stringify(result)).toBe(
    '{"kind":"roots","checkoutRoot":"/runner/worktree","repositoryRoot":"/runner/repo"}'
  );
  expect(call).toHaveBeenCalledExactlyOnceWith(
    "enrolled",
    "git.roots",
    { target: { session: "roots-agent", checkout: "current" } },
    undefined,
    undefined
  );
});

it("forwards checkoutOnly to a healthy local child without changing its target", async () => {
  const call = vi.fn(async () => ({
    repositoryRoot: null,
    checkoutRoot: "/work",
  }));
  const child = { call, connection: { state: "ready" } } as unknown as Runner;
  const request = {
    target: { path: pathFromWire("/work") },
    checkoutOnly: true as const,
  };
  expect(
    await runnerDirectory({ child: () => child })
      .for(controllerPlacement())
      .call("git.roots", request)
  ).toEqual({ repositoryRoot: null, checkoutRoot: "/work" });
  expect(call).toHaveBeenCalledExactlyOnceWith("git.roots", request, {
    wait: false,
  });
});

it("forwards checkoutOnly through the enrolled root-query carrier", async () => {
  const readRepositoryRoots = vi.fn(async () => ({
    repositoryRoot: null,
    checkoutRoot: "/work",
  }));
  const service = {
    call: readRepositoryRoots,
  } as unknown as RemoteRunnerService;
  const runner = createEnrolledCheckoutRunner(
    service,
    "test-runner",
    undefined,
    () => ({}) as never
  );
  const request = {
    target: { path: pathFromWire("/work") },
    checkoutOnly: true as const,
  };
  expect(await runner.call("git.roots", request)).toEqual({
    repositoryRoot: null,
    checkoutRoot: "/work",
  });
  expect(readRepositoryRoots).toHaveBeenCalledExactlyOnceWith(
    "test-runner",
    "git.roots",
    request,
    undefined,
    undefined
  );
});
