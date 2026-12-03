// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useDefaultEngineScope } from "./use-default-engine-scope";
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
afterEach(cleanup);
it("selects the advertised default regardless of order or ID", () => {
  const client = new QueryClient();
  client.setQueryDefaults(["runners"], { staleTime: Infinity });
  client.setQueryData(
    ["runners"],
    [
      { id: "first", isDefault: false },
      { id: "arbitrary-default-id", isDefault: true },
    ]
  );
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result, rerender } = renderHook(
    ({ scope }) => useDefaultEngineScope(scope),
    {
      wrapper,
      initialProps: { scope: undefined as { runnerId: string } | undefined },
    }
  );
  expect(result.current).toEqual({ runnerId: "arbitrary-default-id" });
  rerender({ scope: { runnerId: "selected" } });
  expect(result.current).toEqual({ runnerId: "selected" });
});
