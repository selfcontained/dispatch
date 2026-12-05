import { afterEach, expect, it, vi } from "vitest";
import * as launcher from "@dispatch/runner-client/launcher";
import { LocalRunnerSession } from "@dispatch/runner-client/session";
import { runnerIdentities } from "./identity.js";
import { startLocalRunnerProcess } from "./local.js";

afterEach(() => vi.restoreAllMocks());
it("keeps the endpoint unavailable until the initial binding import completes", async () => {
  vi.spyOn(runnerIdentities, "builtIn").mockReturnValue({
    id: "local",
    name: "Local",
    builtIn: true,
    revoked: false,
  });
  let finishImport!: () => void;
  const imported = new Promise<void>((resolve) => {
    finishImport = resolve;
  });
  const child = {
    pid: 123,
    ready: { socket: "/tmp/unused", nonce: "fixture", frozen: false },
    importBindings: vi.fn(async () => {
      await imported;
      return { added: 1, kept: 0, invalid: 0, frozen: false };
    }),
    close: vi.fn(),
  };
  const state = { state: "ready", runner: child } as unknown as Extract<
    launcher.SupervisorState,
    { state: "ready" }
  >;
  let options!: Parameters<typeof launcher.superviseRunner>[0];
  const supervisor = { state, stop: vi.fn() } as unknown as ReturnType<
    typeof launcher.superviseRunner
  >;
  vi.spyOn(launcher, "superviseRunner").mockImplementation((input) => {
    options = input;
    return supervisor;
  });
  const endpoint = vi
    .spyOn(LocalRunnerSession.prototype, "setEndpoint")
    .mockImplementation(() => {});
  vi.spyOn(LocalRunnerSession.prototype, "call").mockResolvedValue({
    build: { version: "test" },
    sessions: 0,
    memoryUsed: 0,
  } as never);
  let onReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    onReady = resolve;
  });
  const local = startLocalRunnerProcess({
    stateRoot: "/tmp/unused",
    filesRoot: "/tmp/unused",
    build: { version: "test", revision: null },
    bindings: async () => [],
    log: { info() {}, warn() {} },
    onReady,
  });
  try {
    options.onState?.(state);
    await Promise.resolve();
    expect(child.importBindings).toHaveBeenCalledOnce();
    expect(endpoint).not.toHaveBeenCalled();
    finishImport();
    await ready;
    expect(endpoint).toHaveBeenCalledWith({
      socket: "/tmp/unused",
      nonce: "fixture",
    });
  } finally {
    finishImport();
    await local?.stop();
  }
});
