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

const IDLE: MacAppUpdateState = {
  version: "1.0.1",
  phase: "idle",
  availableVersion: null,
  checkedAt: null,
  error: null,
  automatic: false,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Serves `snapshot` for GET and records POSTed actions. */
function serve(
  snapshot: MacAppUpdateSnapshot,
  postStatus = 202,
  pending?: Promise<Response>,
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
        if (pending) return pending;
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
    <QueryClientProvider client={client}>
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
  await screen.findByText(/Installing update/);
  expect(
    (screen.getByTestId("mac-app-check-button") as HTMLButtonElement).disabled
  ).toBe(true);
  expect(screen.queryByTestId("mac-app-install-button")).toBeNull();
});

it("shows a failed request's error", async () => {
  serve({ connected: true, state: IDLE }, 409);
  fireEvent.click(await screen.findByTestId("mac-app-check-button"));
  await screen.findByText("Mac app went away.");
});

it("offers retry for supported recovery and sends the command", async () => {
  const posted = serve({
    connected: true,
    state: { ...IDLE, phase: "recovery", recoveryRetry: true },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(posted).toEqual(["retry"]));
  expect(screen.queryByText("Retry Update Recovery")).toBeNull();
});
it.each([undefined, false])(
  "keeps legacy recovery instructions for capability %s",
  async (recoveryRetry) => {
    serve({
      connected: true,
      state: { ...IDLE, phase: "recovery", recoveryRetry },
    });
    await screen.findByText("Retry Update Recovery");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  }
);
it("locks retry during recovery work", async () => {
  serve({
    connected: true,
    state: {
      ...IDLE,
      phase: "recovery",
      recoveryRetry: true,
      recoveryBusy: true,
    },
  });
  await screen.findByText("Retrying recovery");
  expect(
    (screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement)
      .disabled
  ).toBe(true);
});
it("hides retry outside recovery", async () => {
  serve({ connected: true, state: { ...IDLE, recoveryRetry: true } });
  await screen.findByTestId("mac-app-check-button");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("disables retry until the command request settles and shows failures", async () => {
  let resolve!: (value: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  serve(
    {
      connected: true,
      state: { ...IDLE, phase: "recovery", recoveryRetry: true },
    },
    202,
    pending
  );
  const retry = await screen.findByRole("button", { name: "Retry" });
  fireEvent.click(retry);
  await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(true));
  resolve(
    new Response(JSON.stringify({ error: "Recovery failed." }), { status: 409 })
  );
  await screen.findByText("Recovery failed.");
  await waitFor(() =>
    expect((retry as HTMLButtonElement).disabled).toBe(false)
  );
});

it("combines recovery cause, Details and Retry into one alert", async () => {
  serve({
    connected: true,
    state: {
      ...IDLE,
      phase: "recovery",
      recoveryRetry: true,
      error: "Backup failed: access denied.",
    },
  });
  const retry = await screen.findByTestId("mac-app-retry-button");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  const details = screen.getByText("Details").closest("details")!;
  expect(
    details.contains(screen.getByText("Backup failed: access denied."))
  ).toBe(true);
  expect(details.open).toBe(false);
  fireEvent.click(screen.getByText("Details"));
  expect(details.open).toBe(true);
  expect(screen.getByRole("alert").contains(retry)).toBe(true);
  expect(screen.queryByText("Couldn’t update Dispatch.")).toBeNull();
  expect(screen.queryByText("Try again.")).toBeNull();
});

it("keeps the remaining cause in Details after retry clears the recovery latch", async () => {
  const client = new QueryClient();
  const posted = serve(
    {
      connected: true,
      state: {
        ...IDLE,
        phase: "recovery",
        recoveryRetry: true,
        error: "Backup failed.",
      },
    },
    202,
    undefined,
    client
  );
  fireEvent.click(await screen.findByTestId("mac-app-retry-button"));
  await waitFor(() => expect(posted).toEqual(["retry"]));
  act(() => {
    client.setQueryData(["mac-app", "update"], {
      connected: true,
      state: {
        ...IDLE,
        phase: "error",
        recoveryRetry: true,
        error: "Backup failed.",
      },
    });
  });
  await screen.findByText("Couldn’t update Dispatch.");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(
    screen
      .getByText("Details")
      .closest("details")!
      .contains(screen.getByText("Backup failed."))
  ).toBe(true);
  expect(screen.queryByTestId("mac-app-retry-button")).toBeNull();
  client.clear();
});

it("preserves a stopped preparation error without offering recovery retry", async () => {
  const posted = serve({
    connected: true,
    state: {
      ...IDLE,
      phase: "error",
      recoveryRetry: true,
      error: "Update protection stopped: unreadable file.",
      availableVersion: "1.0.2",
    },
  });
  await screen.findByText("Couldn’t update Dispatch.");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(
    screen
      .getByText("Update protection stopped: unreadable file.")
      .closest("details")
  ).toBeTruthy();
  expect(screen.queryByTestId("mac-app-retry-button")).toBeNull();
  expect(
    (screen.getByTestId("mac-app-install-button") as HTMLButtonElement).disabled
  ).toBe(false);
  fireEvent.click(screen.getByTestId("mac-app-check-button"));
  await waitFor(() => expect(posted).toEqual(["check"]));
});
