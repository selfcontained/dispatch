// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineAuthStatus } from "@dispatch/shared";

import { api } from "@/lib/api";

import { EngineSignInSettings } from "./engine-sign-in-settings";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
// The sign-in button has its own login query; it is not under test here.
vi.mock("@/components/app/engine-sign-in", () => ({
  EngineSignIn: () => <button type="button">Sign in</button>,
}));

function renderWith(engines: EngineAuthStatus[]) {
  vi.mocked(api).mockResolvedValue({ engines });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <EngineSignInSettings />
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
});

describe("EngineSignInSettings", () => {
  it("lists only engines whose CLI is installed", async () => {
    renderWith([
      { engine: "claude", installed: true, signedIn: true, detail: "a@b.c" },
      { engine: "codex", installed: true, signedIn: false },
      { engine: "antigravity", installed: false, signedIn: null },
    ]);

    expect(await screen.findByText("Claude Code")).toBeTruthy();
    expect(screen.getByText("Signed in · a@b.c")).toBeTruthy();
    expect(screen.getByText("Signed out")).toBeTruthy();
    expect(screen.queryByTestId("engine-auth-antigravity")).toBeNull();
    expect(screen.queryByText("Not installed")).toBeNull();
  });

  it("says so when no engine CLI is installed", async () => {
    renderWith([
      { engine: "claude", installed: false, signedIn: null },
      { engine: "codex", installed: false, signedIn: null },
      { engine: "antigravity", installed: false, signedIn: null },
    ]);

    expect(
      await screen.findByText(/No engine CLI is installed on this server/)
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });

  it("shows Disabled in Settings without a sign-in action when an installed engine is disabled", async () => {
    renderWith([
      { engine: "claude", installed: true, signedIn: true, detail: "a@b.c" },
      {
        engine: "antigravity",
        installed: true,
        disabled: true,
        signedIn: null,
      },
    ]);

    expect(await screen.findByText("Disabled in Settings")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Sign in" })).toHaveLength(1);
  });
});
