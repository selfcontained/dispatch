// @vitest-environment jsdom
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { refreshRunnerQueries } from "@/lib/runner-cache";
import { api } from "@/lib/api";
import { engineLoginKey, useEngineLogin } from "./use-engine-login";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("./use-default-engine-scope", () => ({
  useDefaultEngineScope: (scope: unknown) => scope,
}));
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(api).mockReset();
});

it("refreshes active login on a runner event without polling", async () => {
  vi.useFakeTimers();
  const scope = { runnerId: "fixture" };
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  });
  const waiting = {
    id: "login",
    engine: "codex",
    status: "waiting",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  client.setQueryData(engineLoginKey("codex", scope), { login: waiting });
  vi.mocked(api).mockResolvedValue({
    ack: { ok: true, login: { ...waiting, status: "succeeded" } },
  });
  const view = renderHook(() => useEngineLogin("codex", scope), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  try {
    expect(view.result.current.login?.status).toBe("waiting");
    expect(api).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(api).not.toHaveBeenCalled();
    await act(async () => {
      await refreshRunnerQueries(client);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(view.result.current.login?.status).toBe("succeeded");
    expect(api).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(api).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
    client.clear();
  }
});
