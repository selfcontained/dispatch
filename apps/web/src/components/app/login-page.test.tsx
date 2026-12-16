// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import type { AuthState } from "@/components/app/types";
import { AuthContext } from "@/contexts/auth-context-core";
import { navigateDocument, safeNextPath } from "@/lib/navigate-document";
import { LoginRoute } from "./login-page";

vi.mock("@/lib/navigate-document", async (original) => ({
  ...(await original<typeof import("@/lib/navigate-document")>()),
  navigateDocument: vi.fn(),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  vi.mocked(navigateDocument).mockReset();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Where() {
  const location = useLocation();
  return (
    <output aria-label="Location">{location.pathname + location.search}</output>
  );
}

function renderLogin(entry: string, authState: AuthState = "needs-login") {
  const handleAuthenticated = vi.fn();
  render(
    <AuthContext.Provider
      value={{
        authState,
        exposed: false,
        handleAuthenticated,
        handleLogout: vi.fn(),
        retryAuth: vi.fn(),
      }}
    >
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/login" element={<LoginRoute />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </AuthContext.Provider>
  );
  return { handleAuthenticated };
}

async function signIn() {
  fireEvent.change(screen.getByTestId("login-password"), {
    target: { value: "secret" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

it("returns to a preview open route with a full navigation after signing in", async () => {
  const next = "/api/v1/previews/prv_fixture0001/open";
  const { handleAuthenticated } = renderLogin(
    `/login?next=${encodeURIComponent(next)}`
  );
  await signIn();
  await waitFor(() => expect(navigateDocument).toHaveBeenCalledWith(next));
  expect(handleAuthenticated).not.toHaveBeenCalled();
});

it("follows a preview open route at once when already signed in", async () => {
  const next = "/api/v1/previews/prv_fixture0001/open";
  renderLogin(`/login?next=${encodeURIComponent(next)}`, "authenticated");
  await waitFor(() => expect(navigateDocument).toHaveBeenCalledTimes(1));
  expect(navigateDocument).toHaveBeenCalledWith(next);
});

it("returns to another same-app page inside the app", async () => {
  const { handleAuthenticated } = renderLogin(
    `/login?next=${encodeURIComponent("/agents/agt_1?tab=chat")}`
  );
  await signIn();
  expect((await screen.findByLabelText("Location")).textContent).toBe(
    "/agents/agt_1?tab=chat"
  );
  expect(handleAuthenticated).toHaveBeenCalled();
  expect(navigateDocument).not.toHaveBeenCalled();
});

it.each([
  "//evil.com",
  "/\\evil.com",
  "https://evil.com",
  "/agents\n//evil.com",
  "/agents\u0000",
  "javascript:alert(1)",
  "/api/v1/previews/../../auth/logout/open",
  "/api/v1/agents",
])("rejects next=%j and goes home", async (next) => {
  renderLogin(`/login?next=${encodeURIComponent(next)}`);
  await signIn();
  expect((await screen.findByLabelText("Location")).textContent).toBe("/");
  expect(navigateDocument).not.toHaveBeenCalled();
});

it("accepts only same-app relative paths", () => {
  expect(safeNextPath("/agents")).toBe("/agents");
  expect(safeNextPath("/a?b=1#c")).toBe("/a?b=1#c");
  for (const value of [
    null,
    "",
    "agents",
    "//evil.com",
    "/\\evil.com",
    "/a\\b",
    "https://evil.com",
    "/a\tb",
    "/a\u007f",
  ])
    expect(safeNextPath(value)).toBeNull();
});
