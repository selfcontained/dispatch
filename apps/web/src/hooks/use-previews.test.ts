// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import type { PreviewMetadata, PreviewSessionResponse } from "@dispatch/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyPreviewClosed,
  applyPreviewUpdated,
  broadcastPreviewRefresh,
  previewQueryKey,
  previewSessionQueryKey,
  usePreview,
  usePreviewEventRelay,
  usePreviewSession,
} from "./use-previews";

const ID = "prv_fixture0501";
const AGENT = "agt_1";

function meta(overrides: Partial<PreviewMetadata> = {}): PreviewMetadata {
  return {
    id: ID,
    agentId: AGENT,
    runnerId: "rnr_fixture",
    runnerLabel: "This machine",
    title: "App",
    port: 5173,
    path: "/",
    status: "open",
    openUrl: `/api/v1/previews/${ID}/open`,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
    closedAt: null,
    ...overrides,
  };
}

function deferredFetch() {
  let resolve!: (body: unknown) => void;
  const fetch = vi.fn(
    () =>
      new Promise<Response>((done) => {
        resolve = (body) =>
          done(
            new Response(JSON.stringify(body), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
      })
  );
  vi.stubGlobal("fetch", fetch);
  return { fetch, resolve: (body: unknown) => resolve(body) };
}

function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("nested Dispatch development previews", () => {
  it.each([
    [ID, "/stream-motion.html", true],
    ["prv_another0001", "/stream-motion.html", false],
    [ID, "/agents", false],
    [ID, "/stream-motion.html?redirect=/agents", false],
  ] as const)(
    "limits the local sample to the configured preview (%s, %s)",
    async (configuredId, path, local) => {
      vi.stubEnv("VITE_DISPATCH_STREAM_MOTION_PREVIEW_ID", configuredId);
      const { fetch, resolve } = deferredFetch();
      const { result } = renderHook(() => usePreviewSession(ID), {
        wrapper: wrapper(new QueryClient()),
      });
      await waitFor(() => expect(fetch).toHaveBeenCalled());
      const proxy = "http://127.0.0.1:41000";
      await act(async () =>
        resolve({
          status: "ready",
          preview: meta({ path }),
          frameOrigin: proxy,
          frameUrl: proxy + path,
        } satisfies PreviewSessionResponse)
      );
      const origin = local ? location.origin : proxy;
      await waitFor(() =>
        expect(result.current.data).toMatchObject({
          frameOrigin: origin,
          frameUrl: origin + path,
        })
      );
    }
  );
});

describe("closing a preview is terminal", () => {
  it("ignores a late preview.updated that still says open", () => {
    const client = new QueryClient();
    client.setQueryData(previewQueryKey(ID), meta());
    applyPreviewClosed(client, ID, AGENT);
    applyPreviewUpdated(client, meta({ title: "Renamed" }));
    const cached = client.getQueryData<PreviewMetadata>(previewQueryKey(ID));
    expect(cached?.status).toBe("closed");
    expect(cached?.title).toBe("Renamed");
  });

  it("keeps a close that lands while the first metadata read is in flight", async () => {
    const { fetch, resolve } = deferredFetch();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => usePreview(ID), {
      wrapper: wrapper(client),
    });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    act(() => applyPreviewClosed(client, ID, AGENT));
    await act(async () => resolve({ previews: { [ID]: meta() } }));
    await waitFor(() => expect(result.current.data?.status).toBe("closed"));
  });

  it("keeps a close that lands while the first wake is in flight", async () => {
    const { fetch, resolve } = deferredFetch();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => usePreviewSession(ID), {
      wrapper: wrapper(client),
    });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    act(() => applyPreviewClosed(client, ID, AGENT));
    await act(async () =>
      resolve({
        status: "ready",
        frameUrl: "https://127.0.0.1:41000/",
        preview: meta(),
      } satisfies Partial<PreviewSessionResponse>)
    );
    await waitFor(() => expect(result.current.data?.status).toBe("closed"));
    expect(
      client.getQueryData<PreviewMetadata>(previewQueryKey(ID))?.status
    ).toBe("closed");
    expect(
      client.getQueryData<PreviewSessionResponse>(previewSessionQueryKey(ID))
        ?.status
    ).toBe("closed");
  });
});

describe("pop-out refresh relay", () => {
  it("re-wakes a pane waiting on its runner when the dashboard refreshes", async () => {
    const client = new QueryClient();
    client.setQueryData<PreviewSessionResponse>(previewSessionQueryKey(ID), {
      status: "runner_offline",
      preview: meta(),
    });
    renderHook(() => usePreviewEventRelay(), { wrapper: wrapper(client) });
    broadcastPreviewRefresh();
    await waitFor(() =>
      expect(
        client.getQueryState(previewSessionQueryKey(ID))?.isInvalidated
      ).toBe(true)
    );
  });
});
