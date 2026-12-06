// @vitest-environment jsdom
import type { MacAppUpdateSnapshot } from "@dispatch/shared";
import {
  focusManager,
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { UseReleaseStreamResult } from "@/hooks/use-release-stream";
import { UpdatesSection } from "./updates-section";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  focusManager.setFocused(undefined);
  notifyManager.setScheduler((callback) => setTimeout(callback, 0));
  vi.useRealTimers();
});
it.each(["MAINTENANCE", "PROBATION"])(
  "shows recovery instead of a version load error during %s",
  async (code) => {
    const posted: string[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/v1/mac-app/update")
        return new Response(
          JSON.stringify({
            connected: true,
            state: {
              version: "1.8.3",
              phase: "recovery",
              availableVersion: null,
              checkedAt: null,
              error: null,
              automatic: true,
              recoveryRetry: true,
            },
          })
        );
      if (url === "/api/v1/mac-app/update/retry" && init?.method === "POST") {
        posted.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return new Response(
        JSON.stringify({ error: "Dispatch is in update maintenance.", code }),
        { status: 503 }
      );
    });
    vi.stubGlobal("fetch", fetch);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    render(
      <QueryClientProvider client={client}>
        <UpdatesSection
          stream={{ status: null, job: null } as UseReleaseStreamResult}
        />
      </QueryClientProvider>
    );
    const retry = await screen.findByTestId("mac-app-retry-button");
    await waitFor(() =>
      expect(client.getQueryState(["release", "app-version"])?.status).toBe(
        "error"
      )
    );
    expect(screen.getByText("The last update didn’t finish.")).toBeTruthy();
    expect(screen.queryByText(/load update settings/i)).toBeNull();
    fireEvent.click(retry);
    await waitFor(() =>
      expect(posted).toEqual(["/api/v1/mac-app/update/retry"])
    );
    client.clear();
  }
);

it.each([false, true])(
  "polls initial and intermediate empty snapshots without UI SSE (connected=%s)",
  async (connected) => {
    vi.useFakeTimers();
    focusManager.setFocused(true);
    notifyManager.setScheduler((callback) => queueMicrotask(callback));
    let snapshot: MacAppUpdateSnapshot = { connected, state: null };
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/v1/mac-app/update") {
          reads++;
          return Response.json(snapshot);
        }
        return Response.json(
          { error: "Dispatch is in update maintenance.", code: "PROBATION" },
          { status: 503 }
        );
      })
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    render(
      <QueryClientProvider client={client}>
        <UpdatesSection
          stream={{ status: null, job: null } as UseReleaseStreamResult}
        />
      </QueryClientProvider>
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByTestId("mac-app-retry-button")).toBeNull();
    const recovery: MacAppUpdateSnapshot = {
      connected: true,
      state: {
        version: "1.8.3",
        phase: "recovery",
        availableVersion: null,
        checkedAt: null,
        error: null,
        automatic: true,
        recoveryRetry: true,
      },
    };
    snapshot = recovery;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(screen.getByTestId("mac-app-retry-button")).toBeTruthy();
    expect(screen.queryByText(/load update settings/i)).toBeNull();
    snapshot = { connected: false, state: null };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(screen.queryByTestId("mac-app-retry-button")).toBeNull();
    snapshot = recovery;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(screen.getByTestId("mac-app-retry-button")).toBeTruthy();
    snapshot = {
      connected: true,
      state: { ...recovery.state!, phase: "idle" },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(screen.queryByTestId("mac-app-retry-button")).toBeNull();
    const settledReads = reads;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(reads).toBe(settledReads);
    client.clear();
  }
);
