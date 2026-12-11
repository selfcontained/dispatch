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
    await vi.waitFor(() => expect(child.importBindings).toHaveBeenCalledOnce());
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

/** A ready, thawed child and the supervisor options the local runner passed. */
function startWithChild(bindings: () => Promise<never[]>) {
  vi.spyOn(runnerIdentities, "builtIn").mockReturnValue({
    id: "local",
    name: "Local",
    builtIn: true,
    revoked: false,
  });
  const child = {
    pid: 123,
    ready: { socket: "/tmp/unused", nonce: "fixture", frozen: false },
    importBindings: vi.fn(async () => ({
      added: 0,
      kept: 0,
      invalid: 0,
      frozen: false,
    })),
    close: vi.fn(),
    fence: vi.fn().mockResolvedValue(undefined),
  };
  const state = { state: "ready", runner: child } as unknown as Extract<
    launcher.SupervisorState,
    { state: "ready" }
  >;
  let options!: Parameters<typeof launcher.superviseRunner>[0];
  vi.spyOn(launcher, "superviseRunner").mockImplementation((input) => {
    options = input;
    return { state, stop: vi.fn() } as unknown as ReturnType<
      typeof launcher.superviseRunner
    >;
  });
  const endpoint = vi
    .spyOn(LocalRunnerSession.prototype, "setEndpoint")
    .mockImplementation(() => {});
  vi.spyOn(LocalRunnerSession.prototype, "call").mockResolvedValue({
    build: { version: "test" },
    sessions: 0,
    memoryUsed: 0,
  } as never);
  const warn = vi.fn();
  const local = startLocalRunnerProcess({
    stateRoot: "/tmp/unused",
    filesRoot: "/tmp/unused",
    build: { version: "test", revision: null },
    bindings,
    log: { info() {}, warn },
  });
  options.onState?.(state);
  return { child, endpoint, warn, local, options, state };
}

it("gives up on a stuck bindings read at the import deadline, then exposes the child", async () => {
  vi.useFakeTimers();
  try {
    const { child, endpoint, warn, local } = startWithChild(
      () => new Promise<never[]>(() => {})
    );
    await vi.advanceTimersByTimeAsync(59_999);
    expect(endpoint).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.importBindings).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ pid: 123 }),
      "Local runner binding import failed"
    );
    expect(endpoint).toHaveBeenCalledWith({
      socket: "/tmp/unused",
      nonce: "fixture",
    });
    await local?.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("leaves the import only what is left of the shared deadline", async () => {
  vi.useFakeTimers();
  try {
    const { child, local } = startWithChild(
      () => new Promise<never[]>((resolve) => setTimeout(resolve, 40_000, []))
    );
    await vi.advanceTimersByTimeAsync(40_000);
    expect(child.importBindings).toHaveBeenCalledWith([], 20_000);
    await local?.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("tells the watchdog a child counts only once it is exposed", async () => {
  vi.useFakeTimers();
  try {
    let finish!: (value: never[]) => void;
    const { endpoint, options, child, local } = startWithChild(
      () => new Promise<never[]>((resolve) => (finish = resolve))
    );
    const exposed = options.health!.exposed!;
    expect(exposed(child as never)).toBe(false);
    finish([]);
    await vi.waitFor(() => expect(endpoint).toHaveBeenCalled());
    expect(exposed(child as never)).toBe(true);
    // A new child after a restart starts unexposed again.
    options.onState?.({
      state: "waiting",
      error: new Error("exited"),
      retryInMs: 1,
    });
    expect(exposed(child as never)).toBe(false);
    await local?.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("reports failed retries and late recovery through fresh self-checks without starting a process", async () => {
  const { local, options, state } = startWithChild(async () => []);
  try {
    expect(local!.status).toEqual({ state: "starting" });
    await vi.waitFor(() => expect(local!.status.state).toBe("ready"));
    options.onState?.({
      state: "waiting",
      error: new launcher.LauncherError(
        "invalid",
        "Runtime directory /private/secret is not private to this user"
      ),
      retryInMs: 1000,
    });
    expect(local!.status).toEqual({
      state: "failed",
      reason: "Runtime permissions or ownership are unsafe",
    });
    options.onState?.({ state: "starting" });
    expect(local!.status.state).toBe("failed");
    options.onState?.(state);
    await vi.waitFor(() => expect(local!.status).toEqual({ state: "ready" }));
  } finally {
    await local?.stop();
  }
});
