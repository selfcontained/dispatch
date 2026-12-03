// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginStatus } from "@/hooks/use-plugin-status";
import { PluginUpdateSettings } from "./plugin-update-settings";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
const { api } = await import("@/lib/api");
const apiMock = vi.mocked(api);
afterEach(() => {
  cleanup();
  apiMock.mockReset();
});
function fixture(overrides: Partial<PluginStatus> = {}): PluginStatus {
  return {
    agentType: "claude",
    installed: true,
    enabled: true,
    currentVersion: "0.5.0",
    latestVersion: "0.5.0",
    updateAvailable: false,
    ...overrides,
  };
}
function setup() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      <PluginUpdateSettings />
    </QueryClientProvider>
  );
}
describe("PluginUpdateSettings", () => {
  it.each([
    {
      agentType: "claude" as const,
      installed: false,
      commands: [
        "claude plugin marketplace add selfcontained/dispatch",
        "claude plugin marketplace update dispatch",
        "claude plugin install dispatch@dispatch",
      ],
    },
    {
      agentType: "claude" as const,
      installed: true,
      commands: [
        "claude plugin marketplace update dispatch",
        "claude plugin update dispatch@dispatch",
      ],
    },
    {
      agentType: "codex" as const,
      installed: false,
      commands: [
        "codex plugin marketplace add selfcontained/dispatch",
        "codex plugin marketplace upgrade dispatch",
        "codex plugin add dispatch@dispatch",
      ],
    },
    {
      agentType: "codex" as const,
      installed: true,
      commands: [
        "codex plugin marketplace upgrade dispatch",
        "codex plugin add dispatch@dispatch",
      ],
    },
  ])(
    "reveals $agentType commands when installed=$installed",
    async ({ agentType, installed, commands }) => {
      apiMock.mockResolvedValueOnce({
        statuses: [fixture({ agentType, installed })],
      });
      setup();
      const toggle = await screen.findByRole("button", {
        name: "Manual commands",
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      for (const command of commands) {
        expect(screen.queryByText(command)).toBeNull();
      }
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      for (const command of commands) {
        expect(screen.getByText(command)).toBeTruthy();
        expect(
          screen.getByRole("button", { name: `Copy ${command}` })
        ).toBeTruthy();
      }
      expect(
        screen.getAllByRole("listitem").map((item) => item.textContent)
      ).toEqual(commands);
      expect(
        screen.queryByText(
          "Skip step 1 if the dispatch marketplace is already added."
        ) !== null
      ).toBe(!installed);
      expect(
        screen.getByText("Then start a fresh agent session.")
      ).toBeTruthy();
      fireEvent.click(toggle);
      expect(screen.queryByText(commands[0])).toBeNull();
    }
  );

  it("keeps installed versions visible when current or disabled", async () => {
    apiMock.mockResolvedValueOnce({
      statuses: [fixture(), fixture({ agentType: "codex", enabled: false })],
    });
    setup();
    expect(await screen.findByText("Up to date")).toBeTruthy();
    expect(screen.getByText("Disabled")).toBeTruthy();
    expect(screen.getAllByText("Installed v0.5.0")).toHaveLength(2);
  });
  it("updates a plugin and keeps the installed row", async () => {
    apiMock.mockResolvedValueOnce({
      statuses: [fixture({ currentVersion: "0.4.0", updateAvailable: true })],
    });
    apiMock.mockResolvedValueOnce({
      ack: {
        ok: true,
        capability: { type: "plugin_status", status: fixture() },
      },
    });
    setup();
    fireEvent.click(
      await screen.findByRole("button", { name: "Update Claude Code plugin" })
    );
    expect(await screen.findByText("Installed v0.5.0")).toBeTruthy();
    expect(apiMock).toHaveBeenCalledWith(
      "/api/v1/engine-management/operations",
      expect.objectContaining({
        body: JSON.stringify({
          scope: { kind: "local" },
          operation: {
            type: "plugin_update",
            engine: "claude",
            plugin: "dispatch@dispatch",
          },
        }),
      })
    );
  });
  it("installs a missing plugin and shows the installed version", async () => {
    apiMock.mockResolvedValueOnce({
      statuses: [
        fixture({
          installed: false,
          enabled: false,
          currentVersion: null,
          latestVersion: null,
        }),
      ],
    });
    apiMock.mockResolvedValueOnce({
      ack: {
        ok: true,
        capability: { type: "plugin_status", status: fixture() },
      },
    });
    setup();
    fireEvent.click(
      await screen.findByRole("button", { name: "Install Claude Code plugin" })
    );
    expect(await screen.findByText("Installed v0.5.0")).toBeTruthy();
    expect(apiMock).toHaveBeenCalledWith(
      "/api/v1/engine-management/operations",
      expect.objectContaining({
        body: JSON.stringify({
          scope: { kind: "local" },
          operation: {
            type: "plugin_install",
            engine: "claude",
            plugin: "dispatch@dispatch",
          },
        }),
      })
    );
  });
  it("does not offer installation when detection failed and allows a fresh check", async () => {
    apiMock.mockResolvedValueOnce({
      statuses: [
        fixture({ installed: false, detectionError: "CLI unavailable" }),
      ],
    });
    apiMock.mockResolvedValueOnce({ statuses: [fixture()] });
    setup();
    expect(await screen.findByText("Status unavailable")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Install Claude Code plugin" })
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Manual commands" }));
    expect(
      screen.getByText("claude plugin marketplace add selfcontained/dispatch")
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Up to date")).toBeTruthy();
    expect(apiMock).toHaveBeenCalledWith(
      "/api/v1/engine-management/plugins?scope=local&refresh=true"
    );
  });
  it("shows installation failures in the row", async () => {
    apiMock.mockResolvedValueOnce({
      statuses: [fixture({ installed: false })],
    });
    apiMock.mockRejectedValueOnce(
      new Error("Failed to register the Dispatch marketplace.")
    );
    apiMock.mockResolvedValue({ statuses: [fixture({ installed: false })] });
    setup();
    fireEvent.click(
      await screen.findByRole("button", { name: "Install Claude Code plugin" })
    );
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "Failed to register"
      )
    );
    expect(
      screen.queryByText("claude plugin marketplace add selfcontained/dispatch")
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run it manually" }));
    expect(
      screen.getByText("claude plugin marketplace add selfcontained/dispatch")
    ).toBeTruthy();
  });

  describe("Antigravity", () => {
    const agy = (overrides: Partial<PluginStatus> = {}) =>
      fixture({
        agentType: "antigravity",
        currentVersion: "0.9.0",
        latestVersion: "0.9.0",
        skillCount: 13,
        ...overrides,
      });

    it.each([
      {
        name: "absent",
        status: agy({
          installed: false,
          enabled: false,
          currentVersion: null,
          latestVersion: null,
          skillCount: undefined,
        }),
        badge: "Not installed",
        detail: "Dispatch skills",
        button: "Install Antigravity plugin",
      },
      {
        name: "installed",
        status: agy(),
        badge: "Up to date",
        detail: "Installed v0.9.0 · 13 skills",
        button: null,
      },
      {
        name: "outdated",
        status: agy({
          currentVersion: "0.8.0",
          latestVersion: "0.9.0",
          updateAvailable: true,
        }),
        badge: "Update available",
        detail: "Installed v0.8.0 → v0.9.0 · 13 skills",
        button: "Update Antigravity plugin",
      },
      {
        name: "failed probe",
        status: agy({
          installed: false,
          enabled: false,
          currentVersion: null,
          latestVersion: null,
          skillCount: undefined,
          detectionError: "Could not find this CLI. Install it, then retry.",
        }),
        badge: "Status unavailable",
        detail: "Could not find this CLI. Install it, then retry.",
        button: null,
      },
    ])("shows the $name state", async ({ status, badge, detail, button }) => {
      apiMock.mockResolvedValueOnce({ statuses: [status] });
      setup();
      expect(await screen.findByText("Antigravity")).toBeTruthy();
      expect(screen.getByText(badge)).toBeTruthy();
      expect(screen.getByText(detail)).toBeTruthy();
      for (const name of [
        "Install Antigravity plugin",
        "Update Antigravity plugin",
      ]) {
        expect(screen.queryByRole("button", { name }) !== null).toBe(
          name === button
        );
      }
    });

    it.each([false, true])(
      "lists the agy install commands when installed=%s",
      async (installed) => {
        apiMock.mockResolvedValueOnce({
          statuses: [agy({ installed })],
        });
        setup();
        fireEvent.click(
          await screen.findByRole("button", { name: "Manual commands" })
        );
        expect(
          screen.getAllByRole("listitem").map((item) => item.textContent)
        ).toEqual([
          'dir="$(mktemp -d)" && git clone --depth 1 https://github.com/selfcontained/dispatch.git "$dir" && agy plugin install "$dir/plugins/dispatch"',
        ]);
        expect(
          screen.queryByText(
            "Skip step 1 if the dispatch marketplace is already added."
          )
        ).toBeNull();
      }
    );

    it("applies an update and shows the verified version", async () => {
      apiMock.mockResolvedValueOnce({
        statuses: [
          agy({
            currentVersion: "0.8.0",
            latestVersion: "0.9.0",
            updateAvailable: true,
          }),
        ],
      });
      apiMock.mockResolvedValueOnce({
        ack: { ok: true, capability: { type: "plugin_status", status: agy() } },
      });
      setup();
      fireEvent.click(
        await screen.findByRole("button", { name: "Update Antigravity plugin" })
      );
      expect(
        await screen.findByText("Installed v0.9.0 · 13 skills")
      ).toBeTruthy();
      expect(apiMock).toHaveBeenCalledWith(
        "/api/v1/engine-management/operations",
        expect.objectContaining({
          body: JSON.stringify({
            scope: { kind: "local" },
            operation: {
              type: "plugin_update",
              engine: "antigravity",
              plugin: "dispatch@dispatch",
            },
          }),
        })
      );
    });
  });
});
