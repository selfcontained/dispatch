import { afterEach, expect, it, vi } from "vitest";
import * as launcher from "@dispatch/runner-client/launcher";
import { LocalSocketConnection } from "@dispatch/runner-client/transport/local-socket";
import {
  RunnerCallError,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { startLocalRunnerProcess } from "./local.js";
import { runnerDirectory } from "./directory.js";
import { controllerPlacement } from "./placement.js";
import {
  openRunnerStartupWindow,
  RUNNER_STARTUP_WAIT_MS,
} from "./startup-window.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const ack = { added: 1, kept: 0, invalid: 0, frozen: false };
function fixture(
  frozen = false,
  bindings: () => Promise<launcher.LauncherBinding[]> = async () => []
) {
  vi.useFakeTimers();
  openRunnerStartupWindow();
  let state: launcher.SupervisorState = { state: "starting" };
  let options!: Parameters<typeof launcher.superviseRunner>[0];
  const children = new Map<string, ReturnType<typeof child>>();
  function child(id: number, startsFrozen = false) {
    const imported = deferred<typeof ack & { error?: string }>();
    const started = deferred<void>();
    const value = {
      pid: id,
      ready: {
        socket: `/tmp/unused-runner-${id}`,
        nonce: "fixture",
        frozen: startsFrozen,
      },
      bound: false,
      imported,
      started,
      importBindings: vi.fn(async () => {
        started.resolve();
        const result = await imported.promise;
        value.bound = !result.invalid && !result.error && !result.frozen;
        return result;
      }),
      fence: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue({ code: 0, signal: null }),
    };
    children.set(value.ready.socket, value);
    return value;
  }
  vi.spyOn(launcher, "superviseRunner").mockImplementation((input) => {
    options = input;
    return {
      get state() {
        return state;
      },
      stop: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof launcher.superviseRunner>;
  });
  const wireCall = vi.fn();
  vi.spyOn(LocalSocketConnection, "connect").mockImplementation(
    async (endpoint) => {
      const selected = children.get(endpoint.socket)!;
      const connection = {
        connected: true,
        onClose: vi.fn(),
        close() {
          connection.connected = false;
        },
        async call(op: string) {
          wireCall(op, selected.pid);
          if (op === "workspace.describe") {
            if (!selected.bound)
              throw new RunnerCallError({
                code: "not_found",
                message: "No checkout is bound to this session",
              });
            return { path: "/tmp/checkout" };
          }
          if (op === "runner.health")
            return {
              build: { version: "test" },
              sessions: 0,
              working: 0,
              memoryUsed: 0,
            };
          return {
            runnerId: "local",
            displayName: "Local",
            protocol: 1,
            build: { version: "test" },
            engines: [],
            capabilities: {},
          };
        },
      };
      return connection as unknown as LocalSocketConnection;
    }
  );
  const log = { info: vi.fn(), warn: vi.fn() };
  const onReady = vi.fn();
  const local = startLocalRunnerProcess({
    stateRoot: "/tmp/unused",
    filesRoot: "/tmp/unused",
    build: { version: "test", revision: null },
    frozen,
    bindings,
    log,
    onReady,
  })!;
  return {
    local,
    log,
    onReady,
    wireCall,
    child,
    emit(next: launcher.SupervisorState) {
      state = next;
      options.onState?.(next);
    },
    start(value: ReturnType<typeof child>) {
      this.emit({
        state: "ready",
        runner: value as unknown as launcher.LaunchedRunner,
      });
    },
    checkout: () =>
      runnerDirectory({ child: () => local.runner }, {
        id: "existing",
        cwd: "/tmp/checkout",
        placement: controllerPlacement(),
      } as never)
        .for(controllerPlacement())
        .call("workspace.describe", { session: sessionFromWire("existing") }),
    probe: () => options.health!.probe(new AbortController().signal),
  };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  openRunnerStartupWindow(0, 0);
});

it("holds a real directory checkout call until initial import finishes", async () => {
  const f = fixture();
  const child = f.child(1);
  f.start(child);
  await child.started.promise;
  let settled = false;
  const call = f.checkout().finally(() => {
    settled = true;
  });
  void call.catch(() => {});
  try {
    await vi.advanceTimersByTimeAsync(25);
    expect(settled).toBe(false);
    expect(f.local.runner.connection.state).not.toBe("ready");
    expect(
      f.wireCall.mock.calls.some(([op]) => op === "workspace.describe")
    ).toBe(false);
    child.imported.resolve(ack);
    await vi.advanceTimersByTimeAsync(25);
    await expect(call).resolves.toEqual({ path: "/tmp/checkout" });
  } finally {
    child.imported.resolve(ack);
    await f.local.stop();
  }
});

it.each(["never", "rejected", "invalid", "error", "frozen"] as const)(
  "reports typed unavailable after the existing startup bound when import is %s",
  async (mode) => {
    const f = fixture();
    const child = f.child(1);
    f.start(child);
    await child.started.promise;
    const call = f.checkout().catch((error) => error);
    try {
      if (mode === "rejected")
        child.imported.reject(new Error("Database unavailable"));
      if (mode === "invalid") child.imported.resolve({ ...ack, invalid: 1 });
      if (mode === "frozen") child.imported.resolve({ ...ack, frozen: true });
      if (mode === "error")
        child.imported.resolve({ ...ack, error: "Binding write failed" });
      await vi.advanceTimersByTimeAsync(RUNNER_STARTUP_WAIT_MS + 25);
      const error = await call;
      expect(error).toBeInstanceOf(RunnerCallError);
      expect(error).toMatchObject({ code: "unavailable" });
      expect(f.onReady).not.toHaveBeenCalled();
      expect(f.local.runner.connection.state).not.toBe("ready");
      if (mode !== "never")
        expect(f.log.warn).toHaveBeenCalledWith(
          expect.objectContaining({ err: expect.any(Error) }),
          "Local runner startup failed"
        );
    } finally {
      child.imported.resolve(ack);
      await f.local.stop();
    }
  }
);

it("puts a supervisor replacement through the same import gate", async () => {
  const f = fixture();
  const first = f.child(1);
  f.start(first);
  first.imported.resolve(ack);
  await vi.advanceTimersByTimeAsync(25);
  await expect(f.checkout()).resolves.toEqual({ path: "/tmp/checkout" });
  f.emit({
    state: "waiting",
    error: new Error("Watchdog health failure"),
    retryInMs: 1,
  });
  const replacement = f.child(2);
  f.start(replacement);
  await replacement.started.promise;
  const call = f.checkout();
  void call.catch(() => {});
  try {
    await vi.advanceTimersByTimeAsync(25);
    expect(f.local.runner.connection.state).not.toBe("ready");
    expect(
      f.wireCall.mock.calls.some(
        ([op, pid]) => op === "workspace.describe" && pid === 2
      )
    ).toBe(false);
    replacement.imported.resolve(ack);
    await vi.advanceTimersByTimeAsync(25);
    await expect(call).resolves.toEqual({ path: "/tmp/checkout" });
  } finally {
    replacement.imported.resolve(ack);
    await f.local.stop();
  }
});

it("keeps frozen probation health available without declaring application readiness", async () => {
  const f = fixture(true);
  const child = f.child(1, true);
  f.start(child);
  try {
    await expect(f.local.activity()).resolves.toBe("idle");
    await expect(f.local.frozenSessions()).resolves.toBe(0);
    await expect(f.probe()).resolves.toMatchObject({ working: 0 });
    expect(f.local.runner.connection.state).not.toBe("ready");
    expect(f.onReady).not.toHaveBeenCalled();
    const call = f.checkout();
    void call.catch(() => {});
    void call.catch(() => {});
    const thaw = f.local.thaw();
    await child.started.promise;
    await vi.advanceTimersByTimeAsync(25);
    expect(f.local.runner.connection.state).not.toBe("ready");
    child.imported.resolve(ack);
    await vi.advanceTimersByTimeAsync(25);
    await thaw;
    await expect(call).resolves.toEqual({ path: "/tmp/checkout" });
    expect(f.onReady).toHaveBeenCalledOnce();
  } finally {
    child.imported.resolve(ack);
    await f.local.stop();
  }
});

it.each([false, true])(
  "keeps database import readiness closed (rejects=%s)",
  async (rejects) => {
    const database = deferred<launcher.LauncherBinding[]>();
    const load = vi.fn(() => database.promise);
    const f = fixture(false, load);
    const child = f.child(1);
    f.start(child);
    const call = f.checkout().catch((error) => error);
    try {
      if (rejects) database.reject(new Error("Database unavailable"));
      await vi.advanceTimersByTimeAsync(RUNNER_STARTUP_WAIT_MS + 25);
      expect(await call).toMatchObject({ code: "unavailable" });
      expect(load).toHaveBeenCalledOnce();
      expect(child.importBindings).not.toHaveBeenCalled();
      expect(f.onReady).not.toHaveBeenCalled();
    } finally {
      database.resolve([]);
      child.imported.resolve(ack);
      await f.local.stop();
    }
  }
);

it("cannot publish a replaced child's late import", async () => {
  const f = fixture();
  const first = f.child(1);
  f.start(first);
  await first.started.promise;
  f.emit({
    state: "waiting",
    error: new Error("Watchdog restart"),
    retryInMs: 1,
  });
  const next = f.child(2);
  f.start(next);
  await next.started.promise;
  const call = f.checkout();
  void call.catch(() => {});
  try {
    first.imported.resolve(ack);
    await vi.advanceTimersByTimeAsync(25);
    expect(f.local.runner.connection.state).not.toBe("ready");
    expect(f.onReady).not.toHaveBeenCalled();
    next.imported.resolve(ack);
    await vi.advanceTimersByTimeAsync(25);
    await expect(call).resolves.toEqual({ path: "/tmp/checkout" });
    expect(f.onReady).toHaveBeenCalledOnce();
  } finally {
    first.imported.resolve(ack);
    next.imported.resolve(ack);
    await f.local.stop();
  }
});

it("fails fast with unavailable during a restart after the startup window", async () => {
  const f = fixture();
  const first = f.child(1);
  f.start(first);
  first.imported.resolve(ack);
  await vi.advanceTimersByTimeAsync(25);
  await expect(f.checkout()).resolves.toEqual({ path: "/tmp/checkout" });
  await vi.advanceTimersByTimeAsync(RUNNER_STARTUP_WAIT_MS + 25);
  f.emit({
    state: "waiting",
    error: new Error("Watchdog restart"),
    retryInMs: 1,
  });
  const next = f.child(2);
  f.start(next);
  await next.started.promise;
  try {
    await expect(f.checkout()).rejects.toMatchObject({ code: "unavailable" });
    expect(f.local.runner.connection.state).not.toBe("ready");
    next.imported.resolve(ack);
    await vi.advanceTimersByTimeAsync(25);
    await expect(f.checkout()).resolves.toEqual({ path: "/tmp/checkout" });
  } finally {
    next.imported.resolve(ack);
    await f.local.stop();
  }
});
