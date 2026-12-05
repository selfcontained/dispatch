// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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
      : { command: "sudo dispatch-runner connect 'https://x/#sha256=y'" }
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

it("says a failed verification without blaming gh, and asks again on Try again", async () => {
  open({
    ...build,
    command: null,
    blocked: { reason: "verification_failed" },
  });
  const blocked = await screen.findByTestId("runner-downloads-blocked");
  expect(blocked.textContent).toContain("Runner download didn’t verify");
  expect(blocked.textContent).not.toContain("GitHub CLI");
  expect(screen.queryByTestId("runner-install-command")).toBeNull();
  const asked = vi
    .mocked(api)
    .mock.calls.filter(([url]) => url === "/api/v1/runners/installer").length;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(
      vi
        .mocked(api)
        .mock.calls.filter(([url]) => url === "/api/v1/runners/installer")
        .length
    ).toBe(asked + 1)
  );
});

it("shows the install command when downloads can be verified", async () => {
  open({ ...build, source: "release", command: "curl -fsSL x | sudo bash" });
  expect(await screen.findByTestId("runner-install-command")).toBeTruthy();
  expect(screen.queryByTestId("runner-downloads-blocked")).toBeNull();
});
