// @vitest-environment jsdom
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ActionBar,
  ActionButton,
  ActionLine,
  useActionFeedback,
  type ActionFeedbackState,
} from "./action-feedback";

afterEach(() => {
  cleanup();
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useActionFeedback", () => {
  it("enters pending on the same frame as the click and transitions to done on resolve", async () => {
    const req = deferred<string>();
    const { result } = renderHook(() => useActionFeedback());
    expect(result.current.state).toEqual({ phase: "idle" });

    let runPromise!: Promise<string | undefined>;
    act(() => {
      runPromise = result.current.run(() => req.promise, {
        pendingLabel: "Installing plugin…",
        doneLabel: (v) => `Installed ${v}`,
      });
    });

    // Same frame, before promise settles:
    expect(result.current.isBusy).toBe(true);
    expect(result.current.state).toEqual({
      phase: "pending",
      label: "Installing plugin…",
      step: undefined,
      totalSteps: undefined,
    });

    await act(async () => {
      req.resolve("0.4.2");
      await runPromise;
    });

    expect(result.current.isBusy).toBe(false);
    expect(result.current.state).toEqual({
      phase: "done",
      label: "Installed 0.4.2",
    });
  });

  it("holds pending across a 202 response until server state advances", async () => {
    const req = deferred<void>();
    const { result, rerender } = renderHook(
      ({ server, version }: { server: ActionFeedbackState; version: string }) =>
        useActionFeedback({
          server,
          holdPendingUntilServer: true,
          serverVersion: version,
        }),
      {
        initialProps: {
          server: { phase: "idle" } as ActionFeedbackState,
          version: "v0",
        },
      }
    );

    let runPromise!: Promise<void | undefined>;
    act(() => {
      runPromise = result.current.run(() => req.promise, {
        pendingLabel: "Checking for updates…",
      });
    });

    await act(async () => {
      req.resolve();
      await runPromise;
    });

    // Still pending after HTTP 202 — zero silent flash back to idle!
    expect(result.current.state).toEqual({
      phase: "pending",
      label: "Checking for updates…",
      step: undefined,
      totalSteps: undefined,
    });

    // Server SSE event arrives with progress:
    rerender({
      server: { phase: "progress", label: "Downloading update…" },
      version: "v1",
    });
    expect(result.current.state).toEqual({
      phase: "progress",
      label: "Downloading update…",
    });

    // Server finishes:
    rerender({
      server: { phase: "done", label: "Up to date" },
      version: "v2",
    });
    expect(result.current.state).toEqual({
      phase: "done",
      label: "Up to date",
    });
  });

  it("overrides a stale server failure on frame 0 when retrying until server advances", async () => {
    const req = deferred<void>();
    const { result, rerender } = renderHook(
      ({ server, version }: { server: ActionFeedbackState; version: string }) =>
        useActionFeedback({
          server,
          holdPendingUntilServer: true,
          serverVersion: version,
        }),
      {
        initialProps: {
          server: {
            phase: "failed",
            label: "Old error",
          } as ActionFeedbackState,
          version: "op-1:failed",
        },
      }
    );

    expect(result.current.state).toEqual({
      phase: "failed",
      label: "Old error",
    });

    act(() => {
      void result.current.run(() => req.promise, {
        pendingLabel: "Starting install…",
        step: 0,
        totalSteps: 4,
      });
    });

    // Immediately pending despite stale server failure:
    expect(result.current.state).toEqual({
      phase: "pending",
      label: "Starting install…",
      step: 0,
      totalSteps: 4,
    });

    // Server moves to new operation progress:
    rerender({
      server: {
        phase: "progress",
        label: "Running the installer…",
        step: 2,
        totalSteps: 4,
      },
      version: "op-2:running",
    });
    expect(result.current.state).toEqual({
      phase: "progress",
      label: "Running the installer…",
      step: 2,
      totalSteps: 4,
    });
  });

  it("exposes a working single retry action when a run fails", async () => {
    let attempt = 0;
    const fn = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("Runner offline");
      return "ok";
    });
    const { result } = renderHook(() => useActionFeedback());

    await act(async () => {
      await result.current.run(fn, {
        pendingLabel: "Installing…",
        doneLabel: "Installed",
      });
    });

    expect(result.current.state.phase).toBe("failed");
    if (result.current.state.phase !== "failed")
      throw new Error("expected failed");
    expect(result.current.state.label).toBe("Runner offline");

    const retry = result.current.state.onRetry;
    await act(async () => {
      retry?.();
    });

    expect(fn).toHaveBeenCalledTimes(2);
    expect(result.current.state).toEqual({ phase: "done", label: "Installed" });
  });
});

describe("ActionLine and ActionBar", () => {
  const view = (state: ActionFeedbackState) => (
    <>
      <ActionLine state={state} rest="Not installed" />
      <ActionBar state={state} label="Install progress" />
    </>
  );

  it("puts the state in the line and the progress on the edge", () => {
    const { rerender } = render(view({ phase: "idle" }));
    expect(screen.getByRole("status").textContent).toBe("Not installed");
    expect(screen.queryByRole("progressbar")).toBeNull();

    rerender(
      view({
        phase: "progress",
        label: "Installing · 3 of 4",
        step: 2,
        totalSteps: 4,
      })
    );
    expect(screen.getByRole("status").textContent).toContain(
      "Installing · 3 of 4"
    );
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "63"
    );

    rerender(view({ phase: "progress", label: "Downloading", percent: 62 }));
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "62"
    );

    rerender(view({ phase: "failed", label: "Install failed" }));
    expect(screen.getByRole("alert").textContent).toContain("Install failed");
  });
});

describe("ActionButton", () => {
  it("names itself by its current label and holds its place without one", () => {
    const labels = ["Install", "Try again"];
    const { rerender } = render(
      <ActionButton label="Install" labels={labels} />
    );
    expect(screen.getByRole("button", { name: "Install" })).toBeTruthy();

    rerender(<ActionButton label={null} labels={labels} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("button", { hidden: true })).toHaveProperty(
      "disabled",
      true
    );
  });
});

it("drops a local failure once the server shows the action ran", async () => {
  const { result, rerender } = renderHook(
    ({ server }: { server: ActionFeedbackState }) =>
      useActionFeedback({ server, holdPendingUntilServer: true }),
    { initialProps: { server: { phase: "idle" } as ActionFeedbackState } }
  );
  await act(async () => {
    await result.current.run(() => Promise.reject(new Error("Timed out")), {
      pendingLabel: "Starting install…",
    });
  });
  expect(result.current.state.phase).toBe("failed");

  rerender({ server: { phase: "progress", label: "Installing · 1 of 4" } });
  expect(result.current.state.phase).toBe("progress");
  rerender({ server: { phase: "idle" } });
  expect(result.current.state).toEqual({ phase: "idle" });
});
