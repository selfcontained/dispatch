// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
vi.mock("framer-motion", async (importOriginal) => {
  const { createFramerMotionMock } =
    await import("@/test-utils/framer-motion-mock");
  return createFramerMotionMock(importOriginal);
});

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
  isDefault: true,
  builtIn: false,
  capabilities: {
    revoke: true,
    rename: true,
    repositoryPicker: true,
    ideOpen: true,
  },
  id,
  name: "Studio",
  status: online ? "online" : "offline",
  updateState: "current",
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

describe.each(["fixture-default", "rnr_ubu"])("runner %s", (id) => {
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

  it("titles a failed plugin check as unchecked, not as not installed", async () => {
    vi.mocked(api).mockImplementation((url) =>
      String(url).includes("/engine-management/plugins")
        ? Promise.resolve({
            statuses: [
              {
                agentType: "claude",
                installed: false,
                enabled: false,
                currentVersion: null,
                latestVersion: null,
                updateAvailable: false,
                detectionError: "Could not check this CLI's plugin status.",
              },
            ],
          })
        : new Promise(() => {})
    );
    show(<EnginePage runner={runner(id, true)} engineId="claude" backTo="/" />);

    await waitFor(() =>
      expect(screen.getByTestId("engine-plugin").textContent).toContain(
        "Couldn’t check"
      )
    );
    const row = screen.getByTestId("engine-plugin");
    expect(row.textContent).not.toContain("Not installed");
    expect(
      within(row).getByRole("button", { name: "Check again" })
    ).toBeTruthy();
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

describe("a Sign in link's one automatic start", () => {
  /** Sign-in requests the page makes; nothing else answers. */
  const starts = () =>
    vi
      .mocked(api)
      .mock.calls.filter(([, init]) =>
        String((init as RequestInit | undefined)?.body ?? "").includes(
          '"login_start"'
        )
      ).length;
  const answerSignIn = () =>
    vi.mocked(api).mockImplementation(async (_url, init) => {
      const body = String((init as RequestInit | undefined)?.body ?? "");
      if (body.includes('"login_status"')) return { ack: { ok: true } };
      if (body.includes('"login_start"'))
        return { ack: { ok: false, error: "Not in this test." } };
      return new Promise(() => {});
    });

  function page(online: boolean) {
    return (
      <EnginePage
        runner={runner("rnr_ubu", online)}
        engineId="claude"
        backTo="/"
      />
    );
  }
  function showAt(url: string, online: boolean) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[url]}>{page(online)}</MemoryRouter>
      </QueryClientProvider>
    );
    return (next: boolean) =>
      view.rerender(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[url]}>{page(next)}</MemoryRouter>
        </QueryClientProvider>
      );
  }

  it("starts once, and not again when the runner drops and returns", async () => {
    answerSignIn();
    const rerender = showAt("/?signin=1", true);
    await waitFor(() => expect(starts()).toBe(1));
    rerender(false);
    rerender(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(starts()).toBe(1);
  });

  it("doesn't start later when the link arrived while the runner was offline", async () => {
    answerSignIn();
    const rerender = showAt("/?signin=1", false);
    rerender(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(starts()).toBe(0);
  });
});

function unreportedRunner(): Runner {
  return {
    ...runner("unreported-peer", true),
    engines: null,
    lastKnown: undefined,
    githubManagement: false,
  };
}
it("keeps the projected null inventory pending until the first read answers", () => {
  vi.mocked(api).mockReturnValue(new Promise(() => {}));
  show(<RunnerDetail runner={unreportedRunner()} />);
  expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();
  expect(screen.queryByText("No engines reported")).toBeNull();
});
it("offers retry after a failed first inventory read, then accepts reported empty inventory", async () => {
  let failed = true;
  vi.mocked(api).mockImplementation(async (url) => {
    if (url.includes("/inventory")) {
      if (failed) throw new Error("inventory unavailable");
      return { entries: [] };
    }
    return { engines: [] };
  });
  show(<RunnerDetail runner={unreportedRunner()} />);
  await screen.findByText("Couldn’t load engines");
  expect(screen.queryByText("No engines reported")).toBeNull();
  failed = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("No engines reported");
  expect(screen.queryByText("Couldn’t load engines")).toBeNull();
});

it("labels the built-in and default runner, display only", () => {
  vi.mocked(api).mockReturnValue(new Promise(() => {}));
  show(
    <RunnerDetail
      runner={{ ...runner("fixture-default", true), builtIn: true }}
    />
  );
  expect(
    screen.getByTestId("runner-label-fixture-default-built-in").textContent
  ).toBe("Built in");
  expect(
    screen.getByTestId("runner-label-fixture-default-default").textContent
  ).toBe("Default");
  cleanup();
  show(
    <RunnerDetail runner={{ ...runner("rnr_ubu", true), isDefault: false }} />
  );
  expect(screen.queryByTestId(/runner-label-/)).toBeNull();
});

it("says plainly when the runner's snapshot has no GitHub CLI", () => {
  vi.mocked(api).mockReturnValue(new Promise(() => {}));
  const base = runner("rnr_ubu", false);
  show(
    <RunnerDetail
      runner={{
        ...base,
        lastKnown: {
          ...base.lastKnown,
          github: {
            status: "unavailable",
            message: "GitHub CLI is missing on this runner.",
          },
        },
      }}
    />
  );
  const github = screen.getByTestId("runner-github");
  expect(github.textContent).toContain("GitHub CLI not installed");
  expect(github.textContent).toContain("Install GitHub CLI on Studio");
  expect(
    within(github).getByRole("link", { name: /Install guide/ })
  ).toBeTruthy();
  expect(github.textContent).not.toContain("missing on this runner");
});

it("holds the engine rows on a skeleton until their status is known", () => {
  vi.mocked(api).mockReturnValue(new Promise(() => {}));
  const base = runner("rnr_ubu", true);
  show(
    <RunnerDetail
      runner={{
        ...base,
        lastKnown: { ...base.lastKnown, engineStatus: undefined },
      }}
    />
  );
  const skeleton = document.querySelector('[aria-busy="true"]');
  expect(skeleton?.children.length).toBe(1);
  expect(screen.queryByTestId("runner-engine-claude")).toBeNull();
});

it("says when checking again for GitHub CLI fails", async () => {
  vi.mocked(api).mockRejectedValue(new Error("offline"));
  const base = runner("rnr_ubu", true);
  show(
    <RunnerDetail
      runner={{
        ...base,
        lastKnown: {
          ...base.lastKnown,
          github: {
            status: "unavailable",
            message: "GitHub CLI is missing on this runner.",
          },
        },
      }}
    />
  );
  const github = screen.getByTestId("runner-github");
  await within(github).findByText("Couldn’t check the account. Try again.");
  expect(github.textContent).toContain("GitHub CLI not installed");
});

it("offers no retry on a runner row whose retry is blocked", () => {
  vi.mocked(api).mockReturnValue(new Promise(() => {}));
  const base = runner("rnr_ubu", true);
  show(
    <RunnerDetail
      runner={{
        ...base,
        lastKnown: {
          ...base.lastKnown,
          engineStatus: [
            {
              ...status,
              update: {
                ...status.update,
                operation: {
                  id: "op-1",
                  engineId: "claude",
                  action: "update",
                  status: "interrupted",
                  phase: "updating",
                  message: "Update outcome is uncertain.",
                  output: "",
                  startedAt: "2026-12-09T14:00:00Z",
                  updatedAt: "2026-12-09T14:00:00Z",
                  finishedAt: "2026-12-09T14:00:00Z",
                  retryBlocked: true,
                },
              },
            },
          ],
        },
      }}
    />
  );
  const row = screen.getByTestId("runner-engine-claude");
  expect(row.textContent).toContain("Update failed");
  expect(within(row).queryByRole("button", { name: "Try again" })).toBeNull();
});
