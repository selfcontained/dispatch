// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import {
  RUNNER_UPDATE_RESULT_REASONS,
  type RunnerUpdateResultReason,
  type RunnerUpdateView,
} from "@dispatch/shared";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runnersQueryKey, type Runner } from "@/hooks/use-runners";
import { api, ApiError } from "@/lib/api";
import { RunnerSoftware } from "./runner-software";

/** The wanted build: newer than the runner's only when a test asks. */
const installer = vi.hoisted(() => ({
  current: {
    version: "1.7.0",
    revision: "aaaaaaa",
    command: "update-command" as string | null,
  } as Record<string, unknown>,
}));
const NEWER = {
  version: "1.8.0",
  revision: "bbbbbbb",
  command: "update-command",
};
const SAME = {
  version: "1.7.0",
  revision: "aaaaaaa",
  command: "update-command",
};

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  api: vi.fn(),
}));
vi.mock("@/components/app/runner-onboarding", () => ({
  RunnerCommand: ({ value }: { value: string }) => (
    <pre data-testid="command">{value}</pre>
  ),
  useRunnerInstaller: () => ({ data: installer.current }),
  RunnerDownloadsBlocked: ({ blocked }: { blocked: { ghVersion: string } }) => (
    <div data-testid="downloads-blocked">{blocked.ghVersion}</div>
  ),
}));

vi.mock("framer-motion", async (importOriginal) => {
  const { createFramerMotionMock } =
    await import("@/test-utils/framer-motion-mock");
  return createFramerMotionMock(importOriginal);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const runner = (
  update?: RunnerUpdateView,
  status: Runner["status"] = "online"
): Runner => ({
  isDefault: true,
  builtIn: false,
  capabilities: {
    revoke: true,
    rename: true,
    repositoryPicker: true,
    ideOpen: true,
  },
  id: "rnr/one",
  name: "Build machine",
  status,
  updateState: "current",

  update,
  healthReceivedAt: "2026-01-15T08:42:17.123Z",
  health: {
    version: "1.7.0",
    revision: "aaaaaaa",
    sessions: 1,
    working: 0,
    cpuPercent: 1,
    memoryUsed: 1,
    memoryTotal: 2,
  },
});

function show(
  update?: RunnerUpdateView,
  health = false,
  automaticUpdates?: boolean
) {
  installer.current = health ? NEWER : SAME;
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const tree = (next?: RunnerUpdateView, status?: Runner["status"]) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RunnerSoftware
          runner={{
            ...runner(next, status),
            automaticUpdates,
            update: {
              ...next,
              software: {
                version: health ? "1.8.0" : "1.7.0",
                upToDate: !health,
                updateAvailable: health,
                command: "update-command",
              },
            },
          }}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree(update));
  return {
    invalidate,
    update: (next?: RunnerUpdateView, status?: Runner["status"]) =>
      view.rerender(tree(next, status)),
  };
}

const text = () => screen.getByTestId("runner-software").textContent;
/** Opens "Details" (if the row offers it) and returns what's behind it. */
const details = (name = "Details") => {
  const trigger = screen.queryByRole("button", { name });
  if (trigger) fireEvent.click(trigger);
  return screen.queryByRole("dialog")?.textContent ?? "";
};
const buttons = () =>
  screen
    .queryAllByRole<HTMLButtonElement>("button")
    .filter((button) => !button.disabled && button.textContent !== "Details");
const version = "1.8.0";
const available = { version, action: "update" } as const;

it("offers Update without a terminal warning", () => {
  show({ available });
  expect(text()).toContain("1.8.0 available");
  expect(text()).not.toContain("closes open terminals");
  expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
});

it.each([
  ["preparing", "Preparing…"],
  ["staging", "Downloading and verifying…"],
  ["settling", "Waiting for work to settle…"],
  ["switching", "Switching to the new build…"],
  ["confirming", "Confirming the new build…"],
  ["cancelling", "Cancelling the update…"],
] as const)("shows %s", (phase, progress) => {
  show({ attempt: { id: "a", phase, version } });
  expect(text()).toContain("Updating to 1.8.0");
  expect(text()).toContain(progress);
  expect(text()).not.toContain("New work waits");
  expect(buttons()).toEqual([]);
});

it("replaces the update phase while offline and restores it on reconnect", () => {
  const update = {
    attempt: { id: "a", phase: "resuming", version, agents: 3 },
  } as const;
  const view = show(update);
  expect(text()).toContain("Resuming 3 agents");
  view.update(update, "offline");
  expect(text()).toContain("Updating to 1.8.0");
  expect(text()).toContain("Waiting for the runner to reconnect…");
  expect(text()).not.toContain("Resuming 3 agents");
  view.update(update, "online");
  expect(text()).toContain("Resuming 3 agents");
  expect(text()).not.toContain("Waiting for the runner to reconnect…");
});

it("shows only the reconnect line, not the agent count, while draining offline", () => {
  const update = {
    attempt: { id: "a", phase: "draining", version, agents: 2 },
  } as const;
  const view = show(update);
  expect(text()).toContain("Waiting on 2 agents");
  view.update(update, "offline");
  expect(text()).toContain("Waiting for the runner to reconnect…");
  expect(text()).not.toContain("Waiting on");
  expect(text()).not.toContain("2 agents");
  // Cancel is still offered while the drain is offline.
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
});

it("says new work waits once, and only while, it is held", () => {
  const view = show({ attempt: { id: "a", phase: "staging", version } });
  expect(details()).not.toContain("New work waits");
  view.update({ attempt: { id: "a", phase: "settling", version, held: true } });
  expect(details()).toContain("New work waits until the update finishes.");
});

it("asks before Update now, and forces only on the confirm", async () => {
  vi.mocked(api).mockResolvedValue({ attemptId: "a" });
  const waiting = {
    attempt: { id: "a", phase: "draining", version, agents: 2 },
  } as const;
  show(waiting);
  fireEvent.click(screen.getByRole("button", { name: "Update now" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("Update Build machine now?");
  expect(dialog.textContent).toContain(
    "Running turns are interrupted and resumed after the update. Any tool call in progress is lost."
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(api).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Update now" }));
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Update now",
    })
  );
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  expect(api).toHaveBeenCalledWith("/api/v1/runners/rnr%2Fone/update", {
    method: "POST",
    body: '{"action":"force","attemptId":"a"}',
  });
});

it("closes the question when the wait ends by itself", async () => {
  const view = show({ attempt: { id: "a", phase: "draining", version } });
  fireEvent.click(screen.getByRole("button", { name: "Update now" }));
  await screen.findByRole("alertdialog");
  view.update({ attempt: { id: "a", phase: "settling", version } });
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it.each([
  ["interrupting", undefined, "Interrupting agents…"],
  ["interrupting", 1, "Interrupting 1 agent"],
  ["interrupting", 3, "Interrupting 3 agents"],
  ["resuming", 3, "Resuming 3 agents"],
] as const)("shows %s with %s agents", (phase, agents, progress) => {
  show({ attempt: { id: "a", phase, version, agents, held: true } });
  expect(text()).toContain(progress);
  expect(text()).not.toContain("New work waits");
  expect(buttons()).toEqual([]);
});

it.each([
  [1, "1 agent still on the previous build"],
  [3, "3 agents still on the previous build"],
])("counts %d agents on the previous build", (count, words) => {
  show({ result: { state: "updated", version }, previousBuildAgents: count });
  expect(text()).toContain("Updated to 1.8.0");
  expect(details()).toContain(words);
});

it("puts a newer update ahead of the last success", () => {
  show({ result: { state: "updated", version: "1.7.0" }, available });
  expect(text()).toContain("1.8.0 available");
  expect(text()).not.toContain("Updated to");
});

it.each([
  ["boot_failed", "The new build didn’t start."],
  ["confirm_timeout", "The new build wasn’t confirmed in time."],
  ["reattach_failed", "Running agents didn’t reconnect to the new build."],
  [
    "trial_interrupted",
    "The runner was interrupted while testing the new build.",
  ],
  ["verify_failed", "The new build didn’t match the one Dispatch sent."],
  ["dispatch_changed", "Dispatch changed builds during the update."],
  ["unknown_code", "The runner restored its previous build."],
])("explains a rollback for %s", (reason, words) => {
  show({
    result: { state: "rolled_back", version, reason },
    available: { version, action: "retry" },
  });
  expect(text()).toContain("Update to 1.8.0 rolled back");
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  const behind = details();
  expect(behind).toContain(words);
  expect(behind).toContain(
    "This build is blocked on this runner until you retry."
  );
});

it.each([
  ["force_timeout", "Dispatch couldn’t stop every agent in time."],
  ["operations_pending", "The runner was still busy, so it didn’t switch."],
  ["download_failed", "The runner couldn’t download the build."],
  [
    "hold_lost",
    "Dispatch lost its hold on the runner, so it stopped the update.",
  ],
  ["verify_failed", "The runner couldn’t download or verify the build."],
  ["settle_timeout", "Work on the runner didn’t settle in time."],
  [
    "attach_unavailable",
    "Dispatch couldn’t reach every agent running on the runner.",
  ],
  ["no_response", "The runner didn’t report back in time."],
  ["unknown_code", "The runner stopped the update."],
])("explains a deferral for %s", (reason, words) => {
  show({ result: { state: "deferred", version, reason }, available });
  expect(text()).toContain("Update to 1.8.0 didn’t finish");
  expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
  expect(details()).toContain(words);
});

it.each(RUNNER_UPDATE_RESULT_REASONS)(
  "has copy for a deferral with %s",
  (reason) => {
    show({ result: { state: "deferred", version, reason }, available });
    expect(details()).not.toContain("The runner stopped the update.");
  }
);

// What can end an update after the runner switched builds.
it.each([
  "boot_failed",
  "cancelled",
  "confirm_timeout",
  "dispatch_changed",
  "identity_mismatch",
  "interrupted",
  "no_response",
  "reattach_failed",
  "switch_timeout",
  "trial_interrupted",
  "verify_failed",
] as const satisfies readonly RunnerUpdateResultReason[])(
  "has copy for a rollback with %s",
  (reason) => {
    show({ result: { state: "rolled_back", version, reason } });
    expect(details()).not.toContain("The runner restored its previous build.");
  }
);

it.each([
  ["drain_cancelled", true],
  ["drain_cancelled", false],
  ["drain_cancelled", undefined],
  ["automatic_drain_cancelled", true],
  ["automatic_drain_cancelled", false],
] as const)(
  "explains %s with automatic updates set to %s",
  (reason, automatic) => {
    show(
      { result: { state: "deferred", version, reason }, available },
      false,
      automatic
    );
    expect(text()).toContain("Update to 1.8.0 was cancelled");
    expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
    expect(
      details().includes(
        "Automatic updates will skip this build. Select Update to install it."
      )
    ).toBe(automatic === true);
  }
);

it.each([
  [true, true, true],
  [true, undefined, false],
  [false, true, false],
] as const)(
  "with automatic=%s and skipped=%s explains the paused build: %s",
  (automatic, automaticSkipped, explained) => {
    show(
      {
        result: {
          state: "deferred",
          version,
          reason: "settle_timeout",
          automaticSkipped,
        },
        available,
      },
      false,
      automatic
    );
    const behind = details();
    expect(behind).toContain("Work on the runner didn’t settle in time.");
    expect(
      behind.includes(
        "Automatic updates will skip this build. Select Update to install it."
      )
    ).toBe(explained);
  }
);

it("names why Dispatch couldn't prepare the build, and offers Update again", () => {
  show({
    available: { version, action: "update" },
    result: { state: "deferred", version, reason: "preparation_failed" },
  });
  expect(text()).toContain("Update to 1.8.0 didn’t finish");
  expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
  expect(details()).toContain("Dispatch couldn’t prepare the build.");
});

it("settles an Update that fails the same way again", async () => {
  vi.mocked(api).mockResolvedValue({ attemptId: "b" });
  const failed = {
    available: { version, action: "update" as const },
    result: {
      state: "deferred" as const,
      version,
      reason: "preparation_failed",
    },
  };
  show(failed);
  const button = screen.getByRole<HTMLButtonElement>("button", {
    name: "Update",
  });
  fireEvent.click(button);
  // The refetched view is identical to the one at the click.
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  await vi.waitFor(() =>
    expect(text()).not.toContain("Starting update to 1.8.0…")
  );
  expect(button.disabled).toBe(false);
  expect(text()).toContain("Update to 1.8.0 didn’t finish");
});

it("names the floor of a refused downgrade", () => {
  show({
    result: {
      state: "deferred",
      version,
      reason: "downgrade",
      floorVersion: "1.9.0",
    },
  });
  expect(text()).toContain("Update to 1.8.0 was refused");
  expect(details()).toContain("Its version floor is 1.9.0.");
});

it("offers Retry for a suppressed build and sends it", async () => {
  vi.mocked(api).mockResolvedValue({ attemptId: "a" });
  const { invalidate } = show({
    result: { state: "deferred", version, reason: "suppressed" },
    available: { version, action: "retry" },
  });
  expect(text()).toContain("Update to 1.8.0 is blocked");
  const behind = details();
  expect(behind).toContain("This build failed on this runner before.");
  // The title already says so.
  expect(behind).not.toContain("until you retry");
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await vi.waitFor(() =>
    expect(invalidate).toHaveBeenCalledWith({ queryKey: runnersQueryKey })
  );
  expect(api).toHaveBeenCalledWith("/api/v1/runners/rnr%2Fone/update", {
    method: "POST",
    body: '{"action":"retry"}',
  });
});

it("names the newer build next to an older failure", () => {
  show({
    result: { state: "rolled_back", version, reason: "dispatch_changed" },
    available: { version: "1.8.1", action: "update" },
  });
  expect(text()).toContain("1.8.1 available");
});

it("sends one request while the first is pending", async () => {
  vi.mocked(api).mockReturnValue(new Promise(() => {}));
  show({ available });
  const button = screen.getByRole<HTMLButtonElement>("button");
  fireEvent.click(button);
  await vi.waitFor(() => expect(text()).toContain("Starting update to 1.8.0…"));
  expect(button.disabled).toBe(true);
  expect(
    screen.getByRole("progressbar", { name: "Runner update" })
  ).toBeTruthy();
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith("/api/v1/runners/rnr%2Fone/update", {
    method: "POST",
    body: '{"action":"update"}',
  });
});

it("shows a refusal, its command, and drops it once an update runs", async () => {
  vi.mocked(api).mockRejectedValue(
    new ApiError(409, "No signed build.", "no_artifact")
  );
  const view = show({ available });
  fireEvent.click(screen.getByRole("button"));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Couldn’t complete the request"
  );
  details();
  expect(screen.getByTestId("command").textContent).toBe("update-command");
  expect(view.invalidate).toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  view.update({ attempt: { id: "a", phase: "staging", version } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByTestId("command")).toBeNull();
  view.update({ result: { state: "updated", version } });
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["with-dispatch", "self"] as const)(
  "uses server update state for %s runners",
  (mode) => {
    installer.current = { ...NEWER, blocked: { reason: "gh_missing" } };
    const view = show({ mode });
    expect(text()).not.toContain("available");
    expect(screen.queryByTestId("downloads-blocked")).toBeNull();
    expect(screen.queryByTestId("command")).toBeNull();
    if (mode === "with-dispatch")
      expect(text()).toContain("Updates with Dispatch");
    view.update({ mode, available });
    if (mode === "self") expect(text()).toContain("1.8.0 available");
    else expect(screen.queryByRole("button")).toBeNull();
  }
);

describe("the manual command", () => {
  it.each([
    ["without the capability", undefined, 1],
    ["after a refusal it cannot retry", { result: { state: "deferred" } }, 1],
    ["while it can update itself", { available }, 0],
    [
      "after the runner's floor refused this build",
      { available, result: { state: "deferred", reason: "downgrade" } },
      1,
    ],
    ["while updating", { attempt: { id: "a", phase: "staging" } }, 0],
    ["when all agents must be idle", { result: { state: "needs_idle" } }, 1],
  ] as const)("shows %s", (_case, update, count) => {
    show(update as RunnerUpdateView | undefined, true);
    details("Update it yourself");
    details();
    expect(screen.queryAllByTestId("command")).toHaveLength(count);
  });

  it("explains needing all agents idle without a button", () => {
    show({ result: { state: "needs_idle", version } });
    expect(text()).toContain("Update to 1.8.0 needs all agents idle");
    expect(details()).toContain(
      "This build can’t take over running agents. When they’re idle, run this on the runner."
    );
    expect(screen.getByTestId("command")).toBeTruthy();
  });

  it("says an unchanged runner is up to date, with nothing to do", () => {
    show(undefined);
    expect(text()).toContain("Up to date");
    expect(screen.queryByRole("button")).toBeNull();
  });
});

it.each(["manual", "blocked", "current", "automatic"] as const)(
  "preserves enrolled runner %s feedback from the server",
  (state) => {
    const software = {
      version: "1.8.0",
      upToDate: state === "current",
      updateAvailable: state !== "current",
      command: state === "blocked" ? null : "server-install-command",
      ...(state === "blocked" && {
        blocked: {
          reason: "gh_too_old" as const,
          ghVersion: "2.45.0",
          minimum: "2.57.0",
        },
      }),
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <RunnerSoftware
            runner={{
              ...runner({
                mode: "self",
                ...(state === "automatic" && { available }),
              }),
              update: {
                mode: "self",
                software,
                ...(state === "automatic" && { available }),
              },
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    if (state === "current") expect(text()).toContain("Up to date");
    else expect(text()).toContain("1.8.0 available");
    if (state === "manual") {
      fireEvent.click(
        screen.getByRole("button", { name: "Update it yourself" })
      );
      expect(screen.getByTestId("command").textContent).toBe(
        "server-install-command"
      );
    }
    if (state === "blocked")
      expect(screen.getByTestId("downloads-blocked").textContent).toBe(
        "2.45.0"
      );
    if (state === "automatic")
      expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
  }
);
