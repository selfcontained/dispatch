// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { RunnerOnboarding, type RunnerInstaller } from "./runner-onboarding";

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  api: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function open(installer: RunnerInstaller) {
  vi.mocked(api).mockImplementation(async (path: string) =>
    path === "/api/v1/runners/installer"
      ? installer
      : { command: "sudo dispatch runner connect 'https://x/#sha256=y'" }
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunnerOnboarding />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Add runner" }));
}

const build = { revision: "abc1234", version: "2.0.0", source: null };

it("names the controller's too-old GitHub CLI instead of an install command", async () => {
  open({
    ...build,
    command: null,
    blocked: {
      reason: "gh_too_old",
      ghVersion: "2.45.0",
      minimum: "2.57.0",
    },
  });
  const blocked = await screen.findByTestId("runner-downloads-blocked");
  expect(blocked.textContent).toContain("Can’t verify runner downloads");
  expect(blocked.textContent).toContain(
    "GitHub CLI on Dispatch · 2.45.0 · needs 2.57.0+"
  );
  expect(
    screen.getByRole("link", { name: "Update GitHub CLI" }).getAttribute("href")
  ).toBe("https://github.com/cli/cli#installation");
  expect(screen.queryByText(/does not serve a runner installer/)).toBeNull();
  // Connecting an installed runner stays available.
  expect(await screen.findByTestId("runner-connect-command")).toBeTruthy();
});

it("asks to install a missing GitHub CLI", async () => {
  open({
    ...build,
    command: null,
    blocked: { reason: "gh_missing", ghVersion: null, minimum: "2.57.0" },
  });
  const blocked = await screen.findByTestId("runner-downloads-blocked");
  expect(blocked.textContent).toContain("not installed · needs 2.57.0+");
  expect(screen.getByRole("link", { name: "Install GitHub CLI" })).toBeTruthy();
});

it("says a failed verification without blaming gh", async () => {
  open({
    ...build,
    command: null,
    blocked: { reason: "verification_failed" },
  });
  const blocked = await screen.findByTestId("runner-downloads-blocked");
  expect(blocked.textContent).toContain("Couldn’t get a verified download");
  expect(blocked.textContent).not.toContain("GitHub CLI");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.queryByTestId("runner-install-command")).toBeNull();
});

it("looks again while blocked and offers the command once gh is fixed", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const answers: RunnerInstaller[] = [
      {
        ...build,
        command: null,
        blocked: {
          reason: "gh_too_old",
          ghVersion: "2.45.0",
          minimum: "2.57.0",
        },
      },
      { ...build, source: "release", command: "curl -fsSL x | sudo bash" },
    ];
    vi.mocked(api).mockImplementation(async (path: string) =>
      path === "/api/v1/runners/installer"
        ? answers.length > 1
          ? answers.shift()
          : answers[0]
        : { command: "sudo dispatch runner connect 'https://x/#sha256=y'" }
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RunnerOnboarding />
      </QueryClientProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "Add runner" }));
    await screen.findByTestId("runner-downloads-blocked");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await screen.findByTestId("runner-install-command")).toBeTruthy();
    expect(screen.queryByTestId("runner-downloads-blocked")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("shows the install command when downloads can be verified", async () => {
  open({ ...build, source: "release", command: "curl -fsSL x | sudo bash" });
  expect(await screen.findByTestId("runner-install-command")).toBeTruthy();
  expect(screen.queryByTestId("runner-downloads-blocked")).toBeNull();
});
