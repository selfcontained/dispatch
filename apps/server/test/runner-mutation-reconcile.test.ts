import { expect, it, vi } from "vitest";
import { RunnerCallError } from "@dispatch/runner-protocol/contract";
import { runnerPluginChecker } from "../src/routes/plugin.js";
const lost = new RunnerCallError({
  code: "unknown_outcome",
  message: "lost reply",
});
it("reads plugin state after a lost apply reply without repeating the mutation", async () => {
  const call = vi.fn().mockRejectedValueOnce(lost).mockResolvedValueOnce({
    installed: true,
    enabled: true,
    currentVersion: "2",
    latestVersion: "2",
    updateAvailable: false,
  });
  const result = await runnerPluginChecker({ call }).update("codex");
  expect(result.status.currentVersion).toBe("2");
  expect(call.mock.calls.map(([op]) => op)).toEqual([
    "engine.plugin.apply",
    "engine.plugin.status",
  ]);
});
it("does not claim success when plugin state cannot confirm completion", async () => {
  const call = vi
    .fn()
    .mockRejectedValueOnce(lost)
    .mockResolvedValueOnce({ installed: false });
  await expect(runnerPluginChecker({ call }).install("codex")).rejects.toThrow(
    "review it before retrying"
  );
  expect(call).toHaveBeenCalledTimes(2);
});

import { EngineManager } from "../../../packages/runner-host/src/agents/remote/engine-manager.js";
import { requestCheckoutCommand } from "../src/agents/checkout-commands.js";
import { terminalBackendFor } from "../../../packages/runner-host/src/runners/directory.js";
it("reads the login after a lost submission without resending the code", async () => {
  const login = { id: "login", status: "succeeded", needsCode: false };
  const call = vi.fn().mockRejectedValueOnce(lost).mockResolvedValueOnce(login);
  const manager = new EngineManager({
    engineActions: { calls: () => ({ call }) },
  } as never);
  const result = await manager["sessionLogin"](
    { runnerId: "runner" },
    { type: "login_submit", loginId: "login", code: "once" }
  );
  expect(result).toEqual({ ok: true, login });
  expect(call.mock.calls.map(([op]) => op)).toEqual([
    "engine.login.submit",
    "engine.login.status",
  ]);
});
function directory(runner: unknown): any {
  return {
    for: () => runner,
    bind() {
      return this;
    },
  };
}
it("reads the same command receipt after a lost acknowledgement", async () => {
  const call = vi.fn().mockRejectedValue(lost);
  await expect(
    requestCheckoutCommand(
      directory({ call }),
      { id: "agent", placement: "runner" } as never,
      {
        kind: "run",
        checkout: "effective",
        path: "tools",
        state: "digest",
        argv: ["task"],
      }
    )
  ).rejects.toThrow("Command outcome is unknown");
  expect(call).toHaveBeenCalledTimes(2);
  expect(call.mock.calls[1][1]).toEqual(call.mock.calls[0][1]);
});
it("surfaces a retryable terminal-open loss without opening another terminal automatically", async () => {
  const open = vi.fn().mockRejectedValue(lost);
  await expect(
    terminalBackendFor(directory({ open }), {
      id: "agent",
      placement: "runner",
    } as never)(
      () => {},
      () => {}
    )
  ).rejects.toThrow("Retry to open a new terminal");
  expect(open).toHaveBeenCalledTimes(2);
  expect(open.mock.calls[1][1]).toEqual(open.mock.calls[0][1]);
});

it("finishes from the command receipt instead of re-running an uncertain action", async () => {
  const result = { stdout: "once", stderr: "", exitCode: 0 };
  const call = vi
    .fn()
    .mockRejectedValueOnce(lost)
    .mockResolvedValueOnce(result);
  expect(
    await requestCheckoutCommand(
      directory({ call }),
      { id: "agent", placement: "runner" } as never,
      {
        kind: "run",
        checkout: "effective",
        path: "tools",
        state: "digest",
        argv: ["task"],
      }
    )
  ).toEqual(result);
  expect(call.mock.calls[0][1].requestId).toBe(call.mock.calls[1][1].requestId);
});

it("does not confirm a plugin update when the latest version could not be read", async () => {
  const call = vi
    .fn()
    .mockRejectedValueOnce(lost)
    .mockResolvedValueOnce({
      installed: true,
      currentVersion: "1",
      latestVersion: null,
      updateAvailable: false,
    });
  await expect(
    runnerPluginChecker({ call }).update("codex")
  ).rejects.toMatchObject({ code: "unknown_outcome" });
});
it.each(["waiting", "unavailable"])(
  "keeps a lost code submission explicitly uncertain when readback is %s",
  async (status) => {
    const call = vi.fn().mockRejectedValueOnce(lost);
    if (status === "waiting")
      call.mockResolvedValueOnce({
        id: "login",
        status: "waiting",
        needsCode: true,
      });
    else
      call.mockRejectedValueOnce(
        new RunnerCallError({ code: "unavailable", message: "offline" })
      );
    const manager = new EngineManager({
      engineActions: { calls: () => ({ call }) },
    } as never);
    const result = await manager["sessionLogin"](
      { runnerId: "runner" },
      { type: "login_submit", loginId: "login", code: "once" }
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("outcome is unknown"),
    });
    expect(call.mock.calls.map(([op]) => op)).toEqual([
      "engine.login.submit",
      "engine.login.status",
    ]);
  }
);
