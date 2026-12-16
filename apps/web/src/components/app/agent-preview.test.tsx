// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AgentPreview } from "./agent-preview";
import { api } from "@/lib/api";
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
beforeEach(() => localStorage.clear());
afterEach(cleanup);

const preview = (over: Record<string, unknown> = {}) => ({
  id: "prv_fixture0001",
  url: "/api/v1/previews/prv_fixture0001/open",
  title: "Current preview",
  port: 3000,
  path: "/",
  runnerLabel: "devbox",
  status: "open",
  ...over,
});

function renderPreview(agentId: string, response: unknown) {
  vi.mocked(api).mockImplementation(async (path: string) =>
    path.startsWith("/api/v1/previews?ids=")
      ? {
          previews: {
            prv_fixture0001: {
              ...preview(),
              agentId,
              runnerId: "rnr_fixture",
              openUrl: preview().url,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
              closedAt: null,
            },
          },
        }
      : (response as never)
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <AgentPreview agentId={agentId} />
    </QueryClientProvider>
  );
  return client;
}

it.each([
  ["a managed preview", preview(), true],
  [
    "a URL-only preview",
    { url: "https://preview.test", title: "Current preview" },
    false,
  ],
  ["an invalid id", preview({ id: "../other" }), false],
  ["a closed preview", preview({ status: "closed" }), false],
])(
  "shows the sidebar card only for %s that is open",
  async (_, value, visible) => {
    const client = renderPreview("agent-1", { preview: value });
    await waitFor(() =>
      expect(client.getQueryState(["agent-preview", "agent-1"])?.status).toBe(
        "success"
      )
    );
    const card = screen.queryByRole("group", { name: "Current preview" });
    if (visible) {
      expect(card).not.toBeNull();
      const link = screen.getByRole("link", {
        name: "Open site in a new tab · Current preview",
      });
      expect(link.getAttribute("href")).toBe(
        "/api/v1/previews/prv_fixture0001/open"
      );
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
      screen.getByRole("button", { name: "Copy link" });
    } else expect(card).toBeNull();
  }
);

it("hides a dismissed preview by id and keeps the dismissal across remounts", async () => {
  renderPreview("agent-2", { preview: preview() });
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Hide preview Current preview from sidebar",
    })
  );
  expect(screen.queryByRole("group", { name: "Current preview" })).toBeNull();
  expect(
    JSON.parse(
      localStorage.getItem("dispatch:hidden-agent-previews:v2:agent-2") ?? "[]"
    )
  ).toEqual(["prv_fixture0001"]);
});
