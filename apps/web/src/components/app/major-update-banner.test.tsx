// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { CACHED_RELEASE_INFO_QUERY_KEY } from "@/hooks/use-cached-release-info";
import { MAC_APP_UPDATE_QUERY_KEY } from "@/hooks/use-mac-app-update";
import { api } from "@/lib/api";
import { MajorUpdateBanner } from "./major-update-banner";

vi.mock("@/lib/api", () => ({ api: vi.fn(() => new Promise(() => {})) }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function mount({
  owner,
  server,
  mac,
  path = "/",
}: {
  path?: string;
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
  );
}

describe("MajorUpdateBanner", () => {
  it("offers a server-owned major update with one action and no dismiss", () => {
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
    expect(banner.querySelectorAll("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(screen.getByText("updates page")).toBeTruthy();
    // The Updates page holds the real action, so the banner steps aside.
    expect(screen.queryByTestId("major-update-banner")).toBeNull();
    expect(api).not.toHaveBeenCalledWith(
      "/api/v1/release/update",
      expect.anything()
    );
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
