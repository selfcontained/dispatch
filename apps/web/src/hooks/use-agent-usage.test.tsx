// @vitest-environment jsdom
import type { ProviderPlansResponse } from "@dispatch/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));

const { api } = await import("@/lib/api");
const apiMock = vi.mocked(api);

const stored: ProviderPlansResponse = {
  checkedAt: "2026-09-24T09:00:00Z",
  providers: [
    {
      engine: "codex",
      plan: "Pro",
      observedAt: "2026-09-24T09:00:00Z",
      source: "local",
      windows: [{ id: "5h", label: "5-hour", usedPercent: 40, resetsAt: null }],
    },
  ],
};

// The persisted atom reads storage when the hooks' module loads, so seed it
// first.
window.localStorage.setItem(
  "dispatch:usage-plans:fixture-default",
  JSON.stringify(stored)
);
const { useProviderPlans } = await import("./use-agent-usage");

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

describe("useProviderPlans", () => {
  it("opens on the last stored answer, then stores the fresh one", async () => {
    const fresh = { ...stored, checkedAt: "2026-09-24T12:00:00Z" };
    apiMock.mockResolvedValue({
      ack: { ok: true, capability: { type: "provider_usage", usage: fresh } },
    });
    const { result, rerender } = renderHook(
      ({ enabled }) =>
        useProviderPlans(enabled, { runnerId: "fixture-default" }),
      { wrapper, initialProps: { enabled: false } }
    );
    expect(result.current.data).toEqual(stored);
    expect(apiMock).not.toHaveBeenCalled();

    rerender({ enabled: true });
    await waitFor(() => expect(result.current.data).toEqual(fresh));
    expect(apiMock).toHaveBeenCalledWith(
      "/api/v1/engine-management/operations",
      {
        method: "POST",
        body: JSON.stringify({
          scope: { runnerId: "fixture-default" },
          operation: { type: "provider_usage" },
        }),
      }
    );
    expect(
      JSON.parse(
        window.localStorage.getItem("dispatch:usage-plans:fixture-default")!
      )
    ).toEqual(fresh);
  });

  it("keeps the last answer on screen when the refetch fails", async () => {
    apiMock.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(
      () => useProviderPlans(true, { runnerId: "fixture-default" }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.error?.message).toBe("offline"));
    expect(result.current.data?.providers[0]?.engine).toBe("codex");
  });
  it("keeps each runner's saved report isolated", async () => {
    const localBefore = window.localStorage.getItem(
      "dispatch:usage-plans:fixture-default"
    );
    const report = {
      ...stored,
      checkedAt: "2026-09-24T13:00:00Z",
      providers: [],
    };
    apiMock.mockResolvedValue({
      ack: { ok: true, capability: { type: "provider_usage", usage: report } },
    });
    const { result, rerender } = renderHook(
      ({ enabled }) => useProviderPlans(enabled, { runnerId: "r1" }),
      { wrapper, initialProps: { enabled: false } }
    );
    expect(result.current.data).toBeUndefined();
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.data).toEqual(report));
    expect(
      window.localStorage.getItem("dispatch:usage-plans:fixture-default")
    ).toBe(localBefore);
    expect(JSON.parse(String(apiMock.mock.calls[0]![1]!.body)).scope).toEqual({
      runnerId: "r1",
    });
  });
});

it.each(["claude", "codex", "antigravity"] as const)(
  "keeps %s snapshot during Checking and clears it on sign-out",
  async (engine) => {
    const runnerId = `snapshot-${engine}`;
    const good = { ...stored, providers: [{ ...stored.providers[0], engine }] };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(["usage-plans", `runnerId=${runnerId}`], good);
    const checking = {
      ...good,
      providers: [
        { engine, plan: null, observedAt: null, windows: [], checking: true },
      ],
    };
    apiMock.mockResolvedValue({
      ack: {
        ok: true,
        capability: { type: "provider_usage", usage: checking },
      },
    });
    const { result } = renderHook(() => useProviderPlans(true, { runnerId }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await result.current.refresh.mutateAsync();
    await waitFor(() =>
      expect(result.current.data?.providers[0]).toEqual(good.providers[0])
    );
    apiMock.mockResolvedValue({
      ack: {
        ok: true,
        capability: {
          type: "provider_usage",
          usage: {
            ...good,
            providers: [
              {
                engine,
                plan: null,
                observedAt: null,
                windows: [],
                unavailableReason: "Signed out",
              },
            ],
          },
        },
      },
    });
    await result.current.refresh.mutateAsync();
    await waitFor(() =>
      expect(result.current.data?.providers[0]).toMatchObject({
        plan: null,
        windows: [],
        unavailableReason: "Signed out",
      })
    );
  }
);
