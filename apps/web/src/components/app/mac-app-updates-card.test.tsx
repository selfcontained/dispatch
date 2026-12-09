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
import type { MacAppUpdateSnapshot, MacAppUpdateState } from "@dispatch/shared";

import { MacAppUpdatesCard } from "./mac-app-updates-card";

const IDLE: MacAppUpdateState = {
  version: "1.0.1",
  phase: "idle",
  availableVersion: null,
  checkedAt: null,
  error: null,
  automatic: false,
};

afterEach(() => {
  sessionStorage.clear();
  cleanup();
  vi.unstubAllGlobals();
});

/** Serves `snapshot` for GET and records POSTed actions. */
function serve(snapshot: MacAppUpdateSnapshot, postStatus = 202) {
  const posted: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posted.push(
          (JSON.parse(String(init.body)) as { action: string }).action
        );
        return new Response(
          JSON.stringify(
            postStatus === 202 ? { ok: true } : { error: "Mac app went away." }
          ),
          { status: postStatus }
        );
      }
      return new Response(JSON.stringify(snapshot), { status: 200 });
    })
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MacAppUpdatesCard />
    </QueryClientProvider>
  );
  return posted;
}

it("falls back to menu bar instructions when the Mac app isn't connected", async () => {
  serve({ connected: false, state: null });
  await screen.findByText(/you can also check for and install updates here/);
  expect(screen.queryByTestId("mac-app-check-button")).toBeNull();
});

it("sends a check to the Mac app", async () => {
  const posted = serve({ connected: true, state: IDLE });
  fireEvent.click(await screen.findByTestId("mac-app-check-button"));
  await waitFor(() => expect(posted).toEqual(["check"]));
});

it("installs an available update only after confirmation", async () => {
  const posted = serve({
    connected: true,
    state: { ...IDLE, availableVersion: "1.0.2" },
  });
  fireEvent.click(await screen.findByTestId("mac-app-install-button"));
  expect(posted).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Install and restart" }));
  await waitFor(() => expect(posted).toEqual(["install"]));
});

it("names what moving onto v2 changes before installing it", async () => {
  serve({
    connected: true,
    state: { ...IDLE, version: "1.8.2", availableVersion: "2.0.0-beta.1" },
  });
  fireEvent.click(await screen.findByTestId("mac-app-install-button"));
  const dialog = await screen.findByRole("alertdialog", {
    description: /Merges projects that share a repository/,
  });
  expect(dialog.textContent).toContain(
    "Merges projects that share a repository"
  );
  expect(dialog.textContent).toContain("30 days");
});

it("shows up to date after a check finds nothing", async () => {
  serve({
    connected: true,
    state: { ...IDLE, checkedAt: new Date().toISOString() },
  });
  await screen.findByText(/Up to date · checked just now/);
  expect(screen.queryByTestId("mac-app-install-button")).toBeNull();
});

it("locks the controls while installing", async () => {
  serve({
    connected: true,
    state: { ...IDLE, phase: "installing", availableVersion: "1.0.2" },
  });
  await screen.findByText("Installing 1.0.2");
  expect(screen.queryByTestId("mac-app-check-button")).toBeNull();
  expect(screen.queryByTestId("mac-app-install-button")).toBeNull();
});

it("shows a failed request's error", async () => {
  serve({ connected: true, state: IDLE }, 409);
  fireEvent.click(await screen.findByTestId("mac-app-check-button"));
  await screen.findByText(/Mac app went away\./);
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
});

it("shows same-frame checking status and holds it across 202 until server advances", async () => {
  serve({ connected: true, state: IDLE }, 202);
  const checkButton = await screen.findByTestId("mac-app-check-button");
  fireEvent.click(checkButton);
  expect((checkButton as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("status").textContent).toContain(
    "Checking for updates…"
  );
  // Even after the 202 resolves, pending stays held instead of flashing back to idle.
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain(
      "Checking for updates…"
    )
  );
  expect((checkButton as HTMLButtonElement).disabled).toBe(true);
});

it("shows a retry starting instead of the previous failure", async () => {
  const posted = serve({
    connected: true,
    state: {
      ...IDLE,
      phase: "error",
      availableVersion: "1.0.2",
      error: "Signature check failed",
    },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Install and restart" })
  );
  await screen.findByText("Starting update…");
  expect(posted).toEqual(["install"]);
  expect(screen.getByText("Update available")).toBeTruthy();
  expect(
    screen.getByTestId("mac-app-install-button").hasAttribute("disabled")
  ).toBe(true);
  expect(screen.queryByRole("alert")).toBeNull();
  // The failed state slides out.
  await waitFor(() =>
    expect(screen.queryByText("Update didn’t finish")).toBeNull()
  );
  expect(screen.queryByText("Signature check failed")).toBeNull();
});
