// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import {
  daysLeft,
  shortItem,
  PreV2RecoveryPoints,
  type PreV2RecoveryPoint,
} from "./pre-v2-recovery-points";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ api }));

const NOW = Date.parse("2026-12-04T12:00:00Z");

const kept: PreV2RecoveryPoint = {
  transactionId: "t1",
  platform: "macos",
  status: "kept",
  previousVersion: "1.8.2",
  targetVersion: "2.0.0",
  path: "/Users/me/.dispatch-mac-recovery/pre-v2/t1",
  restoreGuide: "/Users/me/.dispatch-mac-recovery/pre-v2/t1/RESTORE.md",
  sizeBytes: 1024 * 1024 * 1024,
  createdAt: "2026-12-01T12:00:00Z",
  expiresAt: "2026-12-31T12:00:00Z",
  reason: null,
  notIncluded: ["Agent media", "Project repositories"],
};

function renderPoints(points: PreV2RecoveryPoint[]) {
  api.mockResolvedValue(points);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <PreV2RecoveryPoints />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  api.mockReset();
});

it("counts whole days left and stops once the backup is due", () => {
  expect(daysLeft("2026-12-31T12:00:00Z", NOW)).toBe(27);
  expect(daysLeft("2026-12-04T13:00:00Z", NOW)).toBe(1);
  expect(daysLeft("2026-12-04T11:00:00Z", NOW)).toBeNull();
  expect(daysLeft("not a date", NOW)).toBeNull();
});

it("shows a kept backup as labelled facts, the days left, and how to roll back", async () => {
  renderPoints([kept]);
  const point = await screen.findByTestId("pre-v2-recovery-point");
  expect(within(point).getByText("Kept")).toBeTruthy();
  expect(within(point).getByTestId("pre-v2-days-left").textContent).toBe(
    "27 days left"
  );
  const facts = Object.fromEntries(
    within(point)
      .getAllByRole("term")
      .map((term) => [term.textContent, term.nextElementSibling?.textContent])
  );
  expect(Object.keys(facts)).toEqual(["From", "Size", "Taken", "Kept until"]);
  expect(facts.From).toBe("1.8.2");
  expect(within(point).getByText(kept.path!)).toBeTruthy();
  const restore = within(point).getByTestId("pre-v2-restore");
  expect(restore.textContent).toContain(
    "To roll back, open RESTORE.md in this folder."
  );
  expect(restore.textContent).toContain("Work since the update is lost");
});

it("keeps what is not in the backup behind a disclosure", async () => {
  renderPoints([kept]);
  const trigger = await screen.findByRole("button", {
    name: "What’s not included",
  });
  expect(screen.queryByText("Agent media")).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByText("Agent media")).toBeTruthy();
});

it("shows a missing backup's reason without a path, expiry or restore step", async () => {
  renderPoints([
    {
      ...kept,
      status: "missing",
      path: null,
      restoreGuide: null,
      sizeBytes: null,
      createdAt: null,
      reason: "The update committed without a kept copy (long detail).",
      notIncluded: [],
    },
  ]);
  const point = await screen.findByTestId("pre-v2-recovery-point");
  expect(within(point).getByText("Missing")).toBeTruthy();
  expect(within(point).getByText("Backup not found.")).toBeTruthy();
  expect(within(point).queryByText(/long detail/)).toBeNull();
  expect(
    within(point)
      .getAllByRole("term")
      .map((t) => t.textContent)
  ).toEqual(["From"]);
  expect(within(point).queryByTestId("pre-v2-days-left")).toBeNull();
  expect(within(point).queryByTestId("pre-v2-restore")).toBeNull();
  expect(within(point).queryByRole("button")).toBeNull();
});

it("shows an expired backup's deletion date and no way back", async () => {
  renderPoints([{ ...kept, status: "expired", path: null }]);
  const point = await screen.findByTestId("pre-v2-recovery-point");
  expect(within(point).getByText("Expired")).toBeTruthy();
  expect(
    within(point)
      .getAllByRole("term")
      .map((t) => t.textContent)
  ).toEqual(["From", "Size", "Taken", "Deleted"]);
  expect(within(point).queryByTestId("pre-v2-days-left")).toBeNull();
  expect(within(point).queryByTestId("pre-v2-restore")).toBeNull();
});

it("stacks one block per backup", async () => {
  renderPoints([
    kept,
    {
      ...kept,
      transactionId: "t2",
      status: "unverified",
      reason: "The integrity check has not finished yet.",
    },
  ]);
  const points = await screen.findAllByTestId("pre-v2-recovery-point");
  expect(points).toHaveLength(2);
  expect(within(points[1]!).getByText("Not verified")).toBeTruthy();
  expect(within(points[1]!).getByTestId("pre-v2-note").textContent).toBe(
    "Check this backup before rolling back."
  );
  expect(
    within(points[1]!).queryByText("The integrity check has not finished yet.")
  ).toBeNull();
});

it("shortens what is not included to a label", () => {
  expect(shortItem("/home/me/.dispatch/cache (re-downloadable cache)")).toBe(
    "Re-downloadable cache"
  );
  expect(
    shortItem("/Users/me/.dispatch-mac/files (agent media; carry it across)")
  ).toBe("Agent media");
  expect(
    shortItem("Project repositories and worktrees outside the data folder")
  ).toBe("Project repositories and worktrees");
});
