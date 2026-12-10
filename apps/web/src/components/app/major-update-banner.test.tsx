// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Provider as JotaiProvider, createStore } from "jotai";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { CACHED_RELEASE_INFO_QUERY_KEY } from "@/hooks/use-cached-release-info";
import { MAC_APP_UPDATE_QUERY_KEY } from "@/hooks/use-mac-app-update";
import { api } from "@/lib/api";
import { MajorUpdateBanner } from "./major-update-banner";

vi.mock("@/lib/api", () => ({ api: vi.fn(() => new Promise(() => {})) }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.localStorage.clear();
});

function mount({
  owner,
  server,
  mac,
  path = "/",
  store = createStore(),
}: {
  path?: string;
  store?: ReturnType<typeof createStore>;
  owner?: "macos-app";
  server?: { currentTag: string; latestTag: string; updateAvailable: boolean };
  mac?: { version: string; availableVersion: string | null };
}) {
  const client = new QueryClient();
  client.setQueryData(["release", "app-version"], { updateOwner: owner });
  if (server)
    client.setQueryData(CACHED_RELEASE_INFO_QUERY_KEY, { snapshot: server });
  if (mac)
    client.setQueryData(MAC_APP_UPDATE_QUERY_KEY, {
      connected: true,
      state: { phase: "idle", automatic: true, checkedAt: null, ...mac },
    });
  render(
    <JotaiProvider store={store}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/" element={<MajorUpdateBanner />} />
            <Route
              path="/settings/updates"
              element={
                <>
                  <MajorUpdateBanner />
                  <p>updates page</p>
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </JotaiProvider>
  );
}

describe("MajorUpdateBanner", () => {
  it("opens the Updates page from its action without installing", () => {
    mount({
      server: {
        currentTag: "v1.8.4",
        latestTag: "v2.0.0",
        updateAvailable: true,
      },
    });
    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain("v2.0");
    expect(banner.textContent).toContain("A new major version is available.");
    expect(
      screen.queryByRole("button", { name: /update|install/i })
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByText("updates page")).toBeTruthy();
    // The Updates page holds the details and the install, so the banner steps aside.
    expect(screen.queryByTestId("major-update-banner")).toBeNull();
    const paths = vi.mocked(api).mock.calls.map(([path]) => path);
    expect(paths).not.toContain("/api/v1/release/update");
    expect(paths).not.toContain("/api/v1/mac-app/update");
  });

  it("stays dismissed for that major, through later releases of it", () => {
    const server = {
      currentTag: "v1.8.4",
      latestTag: "v2.0.0",
      updateAvailable: true,
    };
    const store = createStore();
    mount({ server, store });
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss v2.0 notice" })
    );
    expect(screen.queryByTestId("major-update-banner")).toBeNull();
    expect(
      window.localStorage.getItem("dispatch:majorUpdateDismissed:v2")
    ).toBe("true");

    cleanup();
    mount({ server, store });
    expect(screen.queryByTestId("major-update-banner")).toBeNull();

    for (const latestTag of ["v2.0.1", "v2.1.0"]) {
      cleanup();
      mount({ server: { ...server, latestTag }, store });
      expect(screen.queryByTestId("major-update-banner")).toBeNull();
    }
  });

  it("reads a dismiss saved by an earlier load", () => {
    window.localStorage.setItem("dispatch:majorUpdateDismissed:v4", "true");
    mount({
      server: {
        currentTag: "v3.2.0",
        latestTag: "v4.0.0",
        updateAvailable: true,
      },
    });
    expect(screen.queryByTestId("major-update-banner")).toBeNull();
  });

  it("comes back when a newer major is offered after a dismiss", () => {
    const store = createStore();
    mount({
      store,
      server: {
        currentTag: "v1.8.4",
        latestTag: "v2.0.0",
        updateAvailable: true,
      },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss v2.0 notice" })
    );
    cleanup();

    mount({
      store,
      server: {
        currentTag: "v1.8.4",
        latestTag: "v3.0.0",
        updateAvailable: true,
      },
    });
    expect(screen.getByRole("status").textContent).toContain("v3.0");
  });

  it("stays hidden when opened on the Updates page", () => {
    mount({
      path: "/settings/updates",
      server: {
        currentTag: "v1.8.4",
        latestTag: "v2.0.0",
        updateAvailable: true,
      },
    });
    expect(screen.getByText("updates page")).toBeTruthy();
    expect(screen.queryByTestId("major-update-banner")).toBeNull();
  });

  it("stays hidden for an update within one major", () => {
    mount({
      server: {
        currentTag: "v1.8.4",
        latestTag: "v1.9.0",
        updateAvailable: true,
      },
    });
    expect(screen.queryByTestId("major-update-banner")).toBeNull();
  });

  it("stays hidden when no update is available", () => {
    mount({
      server: {
        currentTag: "v1.8.4",
        latestTag: "v2.0.0",
        updateAvailable: false,
      },
    });
    expect(screen.queryByTestId("major-update-banner")).toBeNull();
  });

  it("offers 2.x onto v3 the same way", () => {
    mount({
      server: {
        currentTag: "v2.4.1",
        latestTag: "v3.0.0",
        updateAvailable: true,
      },
    });
    expect(screen.getByRole("status").textContent).toContain("v3.0");
  });

  it("reads the Mac app's state on Mac-owned installs", () => {
    mount({
      owner: "macos-app",
      server: {
        currentTag: "v1.8.4",
        latestTag: "v1.8.5",
        updateAvailable: true,
      },
      mac: { version: "1.8.4", availableVersion: "2.0.0" },
    });
    expect(screen.getByRole("status").textContent).toContain("v2.0");
  });

  it("ignores the server snapshot on Mac-owned installs", () => {
    mount({
      owner: "macos-app",
      server: {
        currentTag: "v1.8.4",
        latestTag: "v2.0.0",
        updateAvailable: true,
      },
      mac: { version: "1.8.4", availableVersion: "1.8.5" },
    });
    expect(screen.queryByTestId("major-update-banner")).toBeNull();
  });
});
