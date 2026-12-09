// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import { AgentArchiveCleanupStatus } from "./agent-archive-cleanup-status";

const retryMutate = vi.fn();
const discardMutateAsync = vi.fn();

vi.mock("@/hooks/use-agent-history", () => ({
  useRetryArchiveCleanup: () => ({
    mutate: retryMutate,
    isPending: false,
  }),
  useDiscardArchiveCleanup: () => ({
    mutateAsync: discardMutateAsync,
    isPending: false,
  }),
}));

afterEach(() => {
  cleanup();
  retryMutate.mockReset();
  discardMutateAsync.mockReset();
});

describe("AgentArchiveCleanupStatus", () => {
  it("shows pending cleanup with Retry only and stops row click propagation", () => {
    const onRowClick = vi.fn();
    render(
      <TooltipProvider>
        <div onClick={onRowClick}>
          <AgentArchiveCleanupStatus
            agentId="agt_1"
            cleanup={{
              status: "pending",
              hook: "archive",
              command: ["./bin/dispatch-dev", "down", "--wipe"],
              cwd: "/tmp/wt",
              attempts: 2,
              maxAttempts: 6,
              lastError: "volume busy",
              nextRetryAt: "2026-12-09T12:05:00.000Z",
              updatedAt: "2026-12-09T12:00:00.000Z",
            }}
          />
        </div>
      </TooltipProvider>
    );

    expect(screen.getByText("Cleanup pending")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retryMutate).toHaveBeenCalledWith("agt_1", expect.any(Object));
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it("shows failed cleanup with short error, Retry, and one-confirm Discard", async () => {
    discardMutateAsync.mockResolvedValue({ ok: true });
    const onRowClick = vi.fn();
    render(
      <TooltipProvider>
        <div onClick={onRowClick}>
          <AgentArchiveCleanupStatus
            agentId="agt_2"
            cleanup={{
              status: "failed",
              hook: "archive",
              command: ["./bin/dispatch-dev", "down", "--wipe"],
              cwd: "/tmp/wt",
              attempts: 6,
              maxAttempts: 6,
              lastError: "volume is in use by leftover container",
              nextRetryAt: null,
              updatedAt: "2026-12-09T12:00:00.000Z",
            }}
          />
        </div>
      </TooltipProvider>
    );

    expect(
      screen.getByText(
        "Cleanup failed · volume is in use by leftover container"
      )
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onRowClick).not.toHaveBeenCalled();
    expect(screen.getByText("Discard failed cleanup?")).toBeTruthy();

    // Confirm button inside dialog
    const confirmButtons = screen.getAllByRole("button", { name: "Discard" });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);

    await waitFor(() => {
      expect(discardMutateAsync).toHaveBeenCalledWith("agt_2");
    });
  });
});

it("exposes the full detailed error and disables Retry during background execution", () => {
  const error = "volume is in use " + "detail ".repeat(40);
  render(
    <TooltipProvider>
      <AgentArchiveCleanupStatus
        agentId="agt_long"
        detailed
        cleanup={{
          status: "failed",
          running: true,
          hook: "archive",
          command: null,
          cwd: "/tmp/wt",
          attempts: 6,
          maxAttempts: 6,
          lastError: error,
          nextRetryAt: null,
          updatedAt: "2026-12-09T00:00:00Z",
        }}
      />
    </TooltipProvider>
  );
  expect(screen.getByText(`Cleanup failed · ${error.trim()}`)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Retry" }).hasAttribute("disabled")
  ).toBe(true);
});
