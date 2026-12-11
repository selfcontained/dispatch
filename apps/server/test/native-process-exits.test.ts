import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupNativeFixture,
  nativeDeadline,
  observeNativeProcessExits,
} from "./helpers/native-process-exits.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

function observerChild() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn((signal: NodeJS.Signals) => {
      child.signalCode = signal;
      queueMicrotask(() => child.emit("close", null, signal));
      return true;
    }),
  });
  vi.mocked(spawn).mockReturnValue(
    child as unknown as ReturnType<typeof spawn>
  );
  return child;
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("native fixture failure cleanup without native processes", () => {
  it("unwinds a blocked readiness or exit wait and kills writers before joining their inherited pipes", async () => {
    vi.useFakeTimers();
    const deadline = nativeDeadline();
    const events: string[] = [];
    let releasePipes!: () => void;
    const closed = new Promise<void>((resolve) => {
      releasePipes = resolve;
    });
    const flow = (async () => {
      try {
        await deadline.wait(new Promise<never>(() => {}));
      } finally {
        deadline.close();
        await cleanupNativeFixture(
          () => {
            events.push("kill writers");
            releasePipes();
          },
          closed.then(() => {
            events.push("pipes closed");
          }),
          {
            close: async () => {
              events.push("observer closed");
            },
          }
        );
      }
    })();
    const failed = expect(flow).rejects.toThrow("cleanup deadline");
    await vi.advanceTimersByTimeAsync(20_000);
    await failed;
    expect(events).toEqual(["kill writers", "pipes closed", "observer closed"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["kill", "join"])(
    "disposes the observer even if %s fails",
    async (failure) => {
      const error = new Error(failure);
      const close = vi.fn(async () => {});
      await expect(
        cleanupNativeFixture(
          () => {
            if (failure === "kill") throw error;
          },
          failure === "join" ? Promise.reject(error) : Promise.resolve(),
          { close }
        )
      ).rejects.toBe(error);
      expect(close).toHaveBeenCalledOnce();
    }
  );

  it("clears the failure watchdog after a successful observation", async () => {
    vi.useFakeTimers();
    const deadline = nativeDeadline();
    await expect(deadline.wait(Promise.resolve("kernel event"))).resolves.toBe(
      "kernel event"
    );
    deadline.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(deadline.signal.aborted).toBe(false);
  });

  it.each([false, true])(
    "closes the kernel observer when the deadline expires (registered=%s)",
    async (registered) => {
      vi.useFakeTimers();
      const child = observerChild();
      const deadline = nativeDeadline();
      const registration = observeNativeProcessExits([12345], deadline.signal);
      let failure: Promise<unknown>;
      if (registered) {
        child.stdout.write('{"ready":true}\n');
        const observer = await registration;
        failure = expect(observer.exited).rejects.toThrow("cleanup deadline");
      } else {
        failure = expect(registration).rejects.toThrow("cleanup deadline");
      }
      await vi.advanceTimersByTimeAsync(20_000);
      await failure;
      deadline.close();
      expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
      expect(child.listenerCount("close")).toBe(0);
    }
  );
});
