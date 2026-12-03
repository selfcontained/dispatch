// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EnginePage } from "@/components/runner-settings/engine-page";
import { RunnerDetail } from "@/components/runner-settings/runner-detail";
import type { Runner } from "@/hooks/use-runners";
import { api } from "@/lib/api";

vi.mock("@/lib/api", async () => ({
  ...(await vi.importActual("@/lib/api")),
  api: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
});

const engine = {
  id: "claude" as const,
  label: "Claude Code",
  installed: true,
  signedIn: false,
  version: "2.1.0",
  actions: ["update" as const, "login" as const],
};
const status = {
  ...engine,
  path: "/usr/local/bin/claude",
  install: "",
  update: {
    realPath: null,
    source: "npm",
    canUpdate: true,
    reason: "",
    command: "npm i -g @anthropic-ai/claude-code",
    latestVersion: "2.2.0",
    latestPending: false,
    available: true,
  },
};

/** The same runner, Local or enrolled: only its ID differs. */
const runner = (id: string, online: boolean): Runner => ({
  id,
  name: "Studio",
  status: online ? "online" : "offline",
  engineManagement: online ? true : undefined,
  engineCapabilities: online ? true : undefined,
  githubManagement: online,
  healthReceivedAt: new Date().toISOString(),
  engines: [engine],
  lastKnown: {
    engineStatus: [status],
    plugins: [
      {
        agentType: "claude",
        installed: true,
        enabled: true,
        currentVersion: "1.0.0",
        latestVersion: "1.1.0",
        updateAvailable: true,
      },
    ],
    github: { status: "signed-in", login: "octocat" },
  },
});

function show(element: JSX.Element) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MemoryRouter>{element}</MemoryRouter>
    </QueryClientProvider>
  );
}

const runnerReads = () =>
  vi
    .mocked(api)
    .mock.calls.map(([url]) => String(url))
    .filter((url) => /engine-management|\/github/.test(url));

describe.each(["local", "rnr_ubu"])("runner %s", (id) => {
  it("shows its last-known engines and account offline, actions in place but disabled", () => {
    vi.mocked(api).mockReturnValue(new Promise(() => {}));
    show(<RunnerDetail runner={runner(id, false)} />);

    const row = screen.getByTestId("runner-engine-claude");
    expect(row.textContent).toContain("2.1.0");
    expect(row.textContent).toContain("Signed out");
    expect(within(row).getByRole("button", { name: "Sign in" })).toHaveProperty(
      "disabled",
      true
    );
    const github = screen.getByTestId("runner-github");
    expect(github.textContent).toContain("@octocat");
    expect(
      within(github).getByRole("button", { name: "Sign out" })
    ).toHaveProperty("disabled", true);
    expect(screen.queryByText(/Checking/)).toBeNull();
    expect(screen.queryByText(/reports in/)).toBeNull();
    expect(runnerReads()).toEqual([]);
  });

  it("renders the engine page from the snapshot at once while it's online", () => {
    // Live reads never answer: everything shown comes from the snapshot.
    vi.mocked(api).mockReturnValue(new Promise(() => {}));
    show(<EnginePage runner={runner(id, true)} engineId="claude" backTo="/" />);

    expect(screen.getByText("2.2.0 available")).toBeTruthy();
    expect(screen.getByTestId("engine-update-claude")).toHaveProperty(
      "disabled",
      false
    );
    expect(screen.getByTestId("engine-plugin").textContent).toContain(
      "1.1.0 available"
    );
    expect(screen.queryByText(/Checking/)).toBeNull();
  });

  it("keeps the engine page's actions in place offline, disabled", () => {
    vi.mocked(api).mockReturnValue(new Promise(() => {}));
    show(
      <EnginePage runner={runner(id, false)} engineId="claude" backTo="/" />
    );

    expect(screen.getByTestId("engine-update-claude")).toHaveProperty(
      "disabled",
      true
    );
    expect(
      within(screen.getByTestId("engine-plugin")).getByRole("button", {
        name: "Update",
      })
    ).toHaveProperty("disabled", true);
    expect(
      within(screen.getByTestId("engine-account")).getByRole("button", {
        name: "Sign in",
      })
    ).toHaveProperty("disabled", true);
    expect(runnerReads()).toEqual([]);
  });
});
