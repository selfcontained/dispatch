import { afterEach, expect, it, vi } from "vitest";
import * as launcher from "@dispatch/runner-client/launcher";
import { LocalRunnerSession } from "@dispatch/runner-client/session";
import { runnerIdentities } from "./identity.js";
import { startLocalRunnerProcess } from "./local.js";

afterEach(() => vi.restoreAllMocks());
it("awaits binding import before initial readiness and before thaw returns", async () => {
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
    fence: vi.fn().mockResolvedValue(undefined),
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
    let finishThawImport!: () => void;
    let notifyThawImport!: () => void;
    const thawImport = new Promise<void>((resolve) => {
      finishThawImport = resolve;
    });
    const thawImportStarted = new Promise<void>((resolve) => {
      notifyThawImport = resolve;
    });
    child.importBindings.mockImplementationOnce(async () => {
      notifyThawImport();
      await thawImport;
      return { added: 1, kept: 0, invalid: 0, frozen: false };
    });
    let thawed = false;
    const thaw = local!.thaw().then(() => {
      thawed = true;
    });
    try {
      await thawImportStarted;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(thawed).toBe(false);
    } finally {
      finishThawImport();
      await thaw;
    }
    expect(thawed).toBe(true);
  } finally {
    finishImport();
    await local?.stop();
  }
});
