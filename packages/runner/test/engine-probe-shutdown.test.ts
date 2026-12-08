import { expect, it, vi } from "vitest";

it.each([
  ["SIGTERM", 0],
  ["SIGINT", 0],
  ["SIGHUP", 129],
] as const)(
  "closes transport before exiting for %s with %i",
  async (signal, status) => {
    vi.resetModules();
    const handlers = new Map<string, () => void>();
    const exited = Promise.withResolvers<void>();
    const order: string[] = [];
    const cleanupStarted = Promise.withResolvers<void>();
    const allowCleanup = Promise.withResolvers<void>();
    const once = vi.spyOn(process, "once").mockImplementation(((
      name: string,
      handler: () => void
    ) => {
      handlers.set(name, handler);
      return process;
    }) as typeof process.once);
    const remove = vi.spyOn(process, "removeListener").mockReturnValue(process);
    const exit = vi.spyOn(process, "exit").mockImplementation(((
      code: number
    ) => {
      order.push(`exit:${code}`);
      exited.resolve();
    }) as typeof process.exit);
    try {
      const { installEngineProbeShutdown } =
        await import("../src/workload/shared/process/engine-probes.js");
      const dispose = installEngineProbeShutdown(async () => {
        cleanupStarted.resolve();
        await allowCleanup.promise;
        order.push("closed");
      });
      handlers.get(signal)!();
      await cleanupStarted.promise;
      expect(exit).not.toHaveBeenCalled();
      allowCleanup.resolve();
      await exited.promise;
      expect(order).toEqual(["closed", `exit:${status}`]);
      dispose();
    } finally {
      once.mockRestore();
      remove.mockRestore();
      exit.mockRestore();
    }
  }
);

it("exits after the owner deadline even if cleanup cannot be aborted", async () => {
  vi.resetModules();
  const handlers = new Map<string, () => void>();
  const exited = Promise.withResolvers<void>();
  let deadline!: () => void;
  const cancel = vi.fn();
  const close = vi.fn(() => new Promise<void>(() => {}));
  const once = vi.spyOn(process, "once").mockImplementation(((
    name: string,
    handler: () => void
  ) => {
    handlers.set(name, handler);
    return process;
  }) as typeof process.once);
  const remove = vi.spyOn(process, "removeListener").mockReturnValue(process);
  const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
    expect(code).toBe(0);
    exited.resolve();
  }) as typeof process.exit);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { installEngineProbeShutdown } =
      await import("../src/workload/shared/process/engine-probes.js");
    const dispose = installEngineProbeShutdown(close, {
      ownerCleanupMs: 50,
      after(ms, run) {
        expect(ms).toBe(50);
        deadline = run;
        return cancel;
      },
    });
    handlers.get("SIGTERM")!();
    expect(close).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    deadline();
    await exited.promise;
    expect(cancel).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    dispose();
  } finally {
    once.mockRestore();
    remove.mockRestore();
    exit.mockRestore();
    warn.mockRestore();
  }
});
