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
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { api } from "@/lib/api";
import { navigateDocument } from "@/lib/navigate-document";
import { PreviewOpenRoute } from "./preview-open";

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  api: vi.fn(),
}));
vi.mock("@/lib/navigate-document", async (original) => ({
  ...(await original<typeof import("@/lib/navigate-document")>()),
  navigateDocument: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(api).mockReset();
  vi.mocked(navigateDocument).mockReset();
});
afterEach(cleanup);

function renderRoute(id: string) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { mutations: { retry: false } } })
      }
    >
      <MemoryRouter initialEntries={[`/preview-open/${id}`]}>
        <Routes>
          <Route
            path="/preview-open/:previewId"
            element={<PreviewOpenRoute />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

it("mints the dev preview session once, then fully navigates to the open route", async () => {
  vi.mocked(api).mockResolvedValue({ ok: true });
  renderRoute("prv_fixture0001");
  screen.getByText("Opening preview…");
  await waitFor(() =>
    expect(navigateDocument).toHaveBeenCalledWith(
      "/api/v1/previews/prv_fixture0001/open"
    )
  );
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith("/api/v1/previews/dev-session", {
    method: "POST",
  });
});

it("offers Retry when the session can't be minted", async () => {
  vi.mocked(api)
    .mockRejectedValueOnce(new Error("Origin not allowed"))
    .mockResolvedValueOnce({ ok: false })
    .mockResolvedValueOnce({ ok: true });
  renderRoute("prv_fixture0001");
  await screen.findByText("Couldn’t open preview.");
  expect(navigateDocument).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  // A response without ok: true is a failure too.
  await waitFor(() => expect(api).toHaveBeenCalledTimes(2));
  await screen.findByText("Couldn’t open preview.");
  expect(navigateDocument).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(navigateDocument).toHaveBeenCalledTimes(1));
});

it.each(["not-a-preview", "prv_%2F..%2Fx", "prv_short"])(
  "refuses an invalid id %s without calling the server",
  async (id) => {
    renderRoute(id);
    await screen.findByText("Invalid preview link.");
    expect(api).not.toHaveBeenCalled();
    expect(navigateDocument).not.toHaveBeenCalled();
  }
);
