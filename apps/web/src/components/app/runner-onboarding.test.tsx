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
      : path === "/api/runners"
        ? { runners: [] }
        : path === "/api/v1/runners/connect"
          ? { requests: [] }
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
  const client = new QueryClient();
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
      : path === "/api/runners"
        ? { runners: [] }
        : path === "/api/v1/runners/connect"
          ? { requests: [] }
          : { command: "sudo dispatch runner connect 'https://x/#sha256=y'" }
  );
  render(
    <QueryClientProvider client={client}>
      <RunnerOnboarding />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Add runner" }));
  await screen.findByTestId("runner-downloads-blocked");
  await client.invalidateQueries({ queryKey: ["runner-installer"] });
  expect(await screen.findByTestId("runner-install-command")).toBeTruthy();
  expect(screen.queryByTestId("runner-downloads-blocked")).toBeNull();
  client.clear();
});

it("shows the install command when downloads can be verified", async () => {
  open({ ...build, source: "release", command: "curl -fsSL x | sudo bash" });
  expect(await screen.findByTestId("runner-install-command")).toBeTruthy();
  expect(screen.queryByTestId("runner-downloads-blocked")).toBeNull();
});

it("approves inside Add runner using the terminal code and runner name", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const request = {
    id: "request-1",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  };
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === "/api/v1/runners/connect/request-1/approve") {
      expect(JSON.parse(options!.body as string)).toEqual({
        name: "Build machine",
        code: "ABC123",
      });
      return { id: "runner-1", name: "Build machine" };
    }
    if (path === "/api/v1/runners/connect") return { requests: [request] };
    if (path === "/api/runners") return { runners: [] };
    return { ...build, command: "connect-command" };
  });
  render(
    <QueryClientProvider client={client}>
      <RunnerOnboarding />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Add runner" }));
  await screen.findByRole("heading", {
    name: "A runner is waiting to connect",
  });
  expect(document.activeElement).toBe(
    screen.getByRole("textbox", { name: "Runner name" })
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Runner name" }), {
    target: { value: "Build machine" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Pairing code" }), {
    target: { value: "ABC123" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Approve runner" }));
  await screen.findByText("Approved. Finishing setup on the runner.");
  expect(screen.getByText("Connecting")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Done" }).hasAttribute("disabled")
  ).toBe(true);
  client.setQueryData(
    ["runners"],
    [{ id: "runner-1", name: "Build machine", status: "online" }]
  );
  await screen.findByText("Online");
  expect(screen.getByText("Runner ready.")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Done" }).hasAttribute("disabled")
  ).toBe(false);
  client.clear();
});

it("keeps a wrong-code error in the approval form and lists requests separately", async () => {
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.endsWith("/approve"))
      throw new Error("Pairing code does not match.");
    if (path === "/api/v1/runners/connect")
      return {
        requests: ["first", "second"].map((id) => ({
          id,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600000).toISOString(),
        })),
      };
    if (path === "/api/runners") return { runners: [] };
    return { ...build, command: "connect-command" };
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <RunnerOnboarding />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Add runner" }));
  await screen.findByRole("heading", {
    name: "A runner is waiting to connect",
  });
  expect(screen.getAllByRole("textbox", { name: "Pairing code" })).toHaveLength(
    2
  );
  fireEvent.change(screen.getAllByRole("textbox", { name: "Runner name" })[0], {
    target: { value: "Machine" },
  });
  fireEvent.change(
    screen.getAllByRole("textbox", { name: "Pairing code" })[0],
    { target: { value: "WRONG" } }
  );
  fireEvent.click(screen.getAllByRole("button", { name: "Approve runner" })[0]);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Pairing code does not match."
  );
  expect(api).toHaveBeenCalledWith(
    "/api/v1/runners/connect/first/approve",
    expect.anything()
  );
  client.clear();
});
