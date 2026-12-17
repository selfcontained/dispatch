import { Provider } from "jotai";
import { UI_STREAM_CONNECTION_QUERY_KEY } from "@/hooks/use-ui-stream-connection";
// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MacAppUpdateSnapshot, MacAppUpdateState } from "@dispatch/shared";

import { MacAppUpdatesCard } from "./mac-app-updates-card";
import { MAC_APP_UPDATE_QUERY_KEY } from "@/hooks/use-mac-app-update";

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
  localStorage.clear();
  cleanup();
  vi.unstubAllGlobals();
});

/** Serves `snapshot` for GET and records POSTed actions. */
function serve(
  snapshot: MacAppUpdateSnapshot,
  postStatus = 202,
  cachedInfo: unknown = { snapshot: null },
  client = new QueryClient()
) {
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
      if (_url.includes("/release/cached-info"))
        return new Response(JSON.stringify(cachedInfo), { status: 200 });
      return new Response(JSON.stringify(snapshot), { status: 200 });
    })
  );
  render(
    <Provider>
      <QueryClientProvider client={client}>
        <MacAppUpdatesCard />
      </QueryClientProvider>
    </Provider>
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

it("never claims a new major installs automatically", async () => {
  serve({
    connected: true,
    state: {
      ...IDLE,
      automatic: true,
      version: "1.8.4",
      availableVersion: "2.0.0",
    },
  });
  await screen.findByTestId("mac-app-install-button");
  expect(screen.queryByText(/install(s)? automatically/i)).toBeNull();
});

it("shows up to date after a check finds nothing", async () => {
  serve({
    connected: true,
    state: { ...IDLE, checkedAt: new Date().toISOString() },
  });
  await screen.findByText(/Up to date · checked just now/);
  expect(screen.queryByTestId("mac-app-install-button")).toBeNull();
});

it("hides install actions while installing", async () => {
  serve({
    connected: true,
    state: {
      ...IDLE,
      phase: "installing",
      availableVersion: "1.0.2",
      progress: { step: "prepare", percent: null },
    },
  });
  await screen.findByText("Preparing server");
  expect(screen.queryByRole("button", { name: "Update to 1.0.2" })).toBeNull();
  expect(screen.getByText("Safe to close this page")).toBeTruthy();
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
  await screen.findByText("Starting update");
  expect(posted).toEqual(["install"]);
  expect(screen.queryByRole("alert")).toBeNull();
});

const record = (extra: object) =>
  sessionStorage.setItem(
    "dispatch:updates:mac-app-install",
    JSON.stringify({
      target: "1.0.2",
      from: "1.0.1",
      installing: false,
      ...extra,
    })
  );

it("lets Done dismiss a failed attempt", async () => {
  record({ started: true });
  serve({
    connected: true,
    state: {
      ...IDLE,
      phase: "error",
      availableVersion: "1.0.2",
      error: "No network",
    },
  });
  await screen.findByText("No network");
  fireEvent.click(await screen.findByRole("button", { name: "Done" }));
  expect(sessionStorage.getItem("dispatch:updates:mac-app-install")).toBeNull();
  expect(localStorage.getItem("dispatch:updates:mac-app-attempt")).toBe("null");
});

it("does not infer successful restoration from a newer version alone", async () => {
  record({ installing: true, started: true });
  serve({ connected: true, state: { ...IDLE, version: "1.0.3" } });
  await screen.findByText("Result not reported");
  expect(screen.queryByText("Updated to 1.0.3")).toBeNull();
});

it("shows a new major's details, with the server's release link when it matches", async () => {
  serve(
    {
      connected: true,
      state: { ...IDLE, version: "1.8.4", availableVersion: "2.0.0" },
    },
    202,
    {
      snapshot: {
        latestRelease: {
          tag: "v2.0.0",
          publishedAt: "2026-12-01T12:00:00.000Z",
          url: "https://example.test/releases/v2.0.0",
        },
      },
    }
  );
  const details = await screen.findByTestId("major-update-details");
  expect(details.textContent).toContain("1.8.4");
  expect(details.textContent).toContain(
    "Merges projects that share a repository"
  );
  const link = await screen.findByRole("link", { name: "Release notes" });
  expect(link.getAttribute("href")).toBe(
    "https://example.test/releases/v2.0.0"
  );
  screen.getByText("Installs only when you choose.");
});

it("leaves out a release link that describes another version", async () => {
  serve(
    {
      connected: true,
      state: { ...IDLE, version: "1.8.4", availableVersion: "2.0.1" },
    },
    202,
    {
      snapshot: {
        latestRelease: {
          tag: "v2.0.0",
          publishedAt: "2026-12-01T12:00:00.000Z",
          url: "https://example.test/releases/v2.0.0",
        },
      },
    }
  );
  await screen.findByTestId("major-update-details");
  await waitFor(() =>
    expect(screen.queryByRole("link", { name: "Release notes" })).toBeNull()
  );
});

it("shows a failure's full error, copyable, beside Try again", async () => {
  const error =
    "Recovery does not support external state link /Users/someone/.dispatch-mac/agents/agt_123/worktree/node_modules/.bin/tsx";
  serve({
    connected: true,
    state: { ...IDLE, phase: "error", availableVersion: "1.0.2", error },
  });
  expect((await screen.findByTestId("update-error")).textContent).toBe(error);
  // Announced with the title, in one live region.
  expect(screen.getByRole("alert").textContent).toContain(error);
  expect(screen.getByTestId("update-error-copy")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
});

it("shows no error box for a failure without a message", async () => {
  serve({
    connected: true,
    state: { ...IDLE, phase: "error", availableVersion: "1.0.2" },
  });
  await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByRole("alert").textContent).toContain(
    "Update didn’t finish"
  );
  expect(screen.queryByTestId("update-error")).toBeNull();
});

it("keeps the recovery instruction beside the recovery error", async () => {
  serve({
    connected: true,
    state: { ...IDLE, phase: "recovery", error: "Snapshot rejected a link" },
  });
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Choose Retry Update Recovery");
  expect(screen.getByTestId("update-error").textContent).toBe(
    "Snapshot rejected a link"
  );
});

it("shows measured download percent", async () => {
  serve({
    connected: true,
    state: {
      ...IDLE,
      phase: "downloading",
      progress: { step: "download", percent: 42 },
    },
  });
  await screen.findByText("42%");
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
    "42"
  );
});

it("labels reported backup without a made-up percent", async () => {
  serve({
    connected: true,
    state: {
      ...IDLE,
      phase: "installing",
      progress: { step: "backup", percent: null },
    },
  });
  await screen.findByText("Backing up state");
  expect(
    screen.getByRole("progressbar").getAttribute("aria-valuenow")
  ).toBeNull();
});

it("keeps the target pending until restoration is confirmed", async () => {
  record({ installing: true, started: true });
  serve({
    connected: true,
    state: {
      ...IDLE,
      version: "1.0.2",
      phase: "installing",
      progress: { step: "restore-service", percent: null },
    },
  });
  await screen.findByText("Restoring service");
  expect(screen.queryByText("Updated to 1.0.2")).toBeNull();
});

it("uses an unnumbered restoration label during rollback", async () => {
  serve({
    connected: false,
    state: {
      ...IDLE,
      phase: "installing",
      progress: { step: "rollback", percent: null },
    },
  });
  await screen.findByText("Restoring Dispatch");
  expect(screen.queryByText(/Step \d+ of/)).toBeNull();
});

it("does not call a lost menu app a completed restart", async () => {
  record({ started: true, installing: false });
  serve({ connected: false, state: null });
  await screen.findByText("Result not reported");
  expect(screen.queryByText("Restarting · reconnecting")).toBeNull();
});

it("replaces the last reported step when SSE disconnects, then resumes live reports", async () => {
  const client = new QueryClient();
  client.setQueryData(UI_STREAM_CONNECTION_QUERY_KEY, "connected");
  const state: MacAppUpdateState = {
    ...IDLE,
    availableVersion: "2.0.4",
    phase: "installing",
    progress: { step: "backup", percent: null },
  };
  serve({ connected: true, state }, 202, { snapshot: null }, client);
  await screen.findByText("Backing up state");
  act(() => {
    client.setQueryData(UI_STREAM_CONNECTION_QUERY_KEY, "disconnected");
  });
  await screen.findByText("Restarting · reconnecting");
  expect(screen.queryByText("Backing up state")).toBeNull();
  act(() => {
    client.setQueryData(UI_STREAM_CONNECTION_QUERY_KEY, "connected");
    client.setQueryData(MAC_APP_UPDATE_QUERY_KEY, {
      connected: false,
      state: { ...state, progress: { step: "health", percent: null } },
    });
  });
  await screen.findByText("Checking readiness");
});

it("matches the web retry instruction to its Try again button", async () => {
  serve({
    connected: true,
    state: {
      ...IDLE,
      phase: "error",
      availableVersion: "2.0.4",
      error:
        "Backup verification failed. Your data is preserved; choose Retry Update Recovery.",
    },
  });
  await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByTestId("update-error").textContent).toContain(
    "choose Try again."
  );
  expect(screen.getByTestId("update-error").textContent).not.toContain(
    "Retry Update Recovery"
  );
});

const COMPLETED: MacAppUpdateSnapshot = {
  connected: true,
  state: { ...IDLE, version: "1.0.2" },
  recovery: {
    id: "done",
    phase: "committed",
    oldBuild: "100",
    targetBuild: "101",
    error: null,
    serviceRestored: true,
  },
};
it("shows a fresh native error after Done with the old journal still present", async () => {
  const client = new QueryClient();
  serve(COMPLETED, 202, { snapshot: null }, client);
  fireEvent.click(await screen.findByRole("button", { name: "Done" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Check for updates" })
  );
  act(() => {
    client.setQueryData(MAC_APP_UPDATE_QUERY_KEY, {
      ...COMPLETED,
      state: { ...COMPLETED.state!, phase: "error", error: "New check failed" },
    });
  });
  await screen.findByText("New check failed", { exact: false });
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
});
it("shows a rejected check after Done rather than the old outcome", async () => {
  serve(COMPLETED, 409);
  fireEvent.click(await screen.findByRole("button", { name: "Done" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Check for updates" })
  );
  await screen.findByText(/Mac app went away/);
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
});
it("shows a later automatic download before its new journal exists", async () => {
  const client = new QueryClient();
  serve(COMPLETED, 202, { snapshot: null }, client);
  fireEvent.click(await screen.findByRole("button", { name: "Done" }));
  act(() => {
    client.setQueryData(MAC_APP_UPDATE_QUERY_KEY, {
      ...COMPLETED,
      state: {
        ...COMPLETED.state!,
        phase: "downloading",
        availableVersion: "1.0.3",
        progress: { step: "download", percent: 41 },
      },
    });
  });
  await screen.findByText("41%");
  expect(screen.queryByRole("button", { name: "Update to 1.0.3" })).toBeNull();
});
it("settles a joined install whose target was initially unknown", async () => {
  const client = new QueryClient();
  serve(
    {
      connected: true,
      state: {
        ...IDLE,
        phase: "installing",
        progress: { step: "prepare", percent: null },
      },
    },
    202,
    { snapshot: null },
    client
  );
  await screen.findByText("Preparing server");
  act(() => {
    client.setQueryData(MAC_APP_UPDATE_QUERY_KEY, COMPLETED);
  });
  await screen.findByText("Updated to 1.0.2");
});
it("does not turn artifact maintenance after a check into an update attempt", async () => {
  const client = new QueryClient();
  serve(
    { connected: true, state: { ...IDLE, phase: "checking" } },
    202,
    { snapshot: null },
    client
  );
  await screen.findByRole("status");
  act(() => {
    client.setQueryData(MAC_APP_UPDATE_QUERY_KEY, {
      connected: true,
      state: { ...IDLE, phase: "installing", progress: null },
    });
  });
  act(() => {
    client.setQueryData(MAC_APP_UPDATE_QUERY_KEY, {
      connected: true,
      state: IDLE,
    });
  });
  await screen.findByRole("button", { name: "Check for updates" });
  expect(screen.queryByText("Result not reported")).toBeNull();
  expect(localStorage.getItem("dispatch:updates:mac-app-attempt")).toBeNull();
});
