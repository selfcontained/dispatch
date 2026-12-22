// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatTurnEntry } from "@dispatch/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { updateComposerTurn } from "@/hooks/use-composer-turn";
import { turnEntry } from "@/test-utils/blocks";
import { ComposerActivity } from "./composer-activity";
import { ComposerActivityProvider } from "./composer-activity-context";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ api }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  api.mockReset();
});

it("keeps expanded command output while the composer recovers compacted final details", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const startedAt = "2026-09-07T10:00:00Z";
  const output = "Draft preserved after a thread switch.\n".repeat(40);
  const entry = (settled: boolean, terminalOutput?: string) =>
    turnEntry({
      id: "reply",
      streamId: "source",
      author: { kind: "agent", agentId: "worker" },
      turn: {
        settled,
        trace: {
          startedAt,
          detailsOmitted: !terminalOutput,
          ...(settled
            ? { endedAt: "2026-09-07T10:00:01Z", finalResult: "ok" as const }
            : {}),
          steps: [
            {
              id: "command",
              kind: "execute",
              label: "pnpm test",
              startedAt,
              status: settled ? "ok" : "running",
              detail: {
                input: { command: "pnpm test" },
                ...(terminalOutput ? { terminalOutput } : {}),
              },
            },
          ],
        },
      },
    });
  const live = entry(false, output);
  const compact = entry(true);
  const full = entry(true, output + "All checks passed");
  let finish!: (result: { turn: ChatTurnEntry }) => void;
  api.mockResolvedValueOnce({ entry: live }).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TooltipProvider>
          <ComposerActivityProvider
            agent={{
              id: "worker",
              currentTurn: {
                streamId: "source",
                blockId: "reply",
                threadId: null,
              },
            }}
          >
            <div data-chat-surface="">
              <form>
                <ComposerActivity agentId="worker" />
              </form>
            </div>
          </ComposerActivityProvider>
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );

  fireEvent.click(await screen.findByRole("button", { name: /^Activity/ }));
  const step = screen.getByRole("button", { name: /pnpm test, running/ });
  fireEvent.click(step);
  fireEvent.click(screen.getByTestId("harness-block-toggle"));
  expect(api).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("harness-plain").textContent).toContain(
    "Draft preserved"
  );

  act(() => updateComposerTurn(client, compact));
  await screen.findByText("Loading full activity details…");
  expect(api).toHaveBeenCalledWith("/api/v1/streams/source/blocks/reply/turn");
  expect(screen.getByTestId("harness-plain").textContent).toContain(
    "Draft preserved"
  );
  await act(async () => finish({ turn: full.block.turn! }));
  await screen.findByText(/All checks passed/);
  expect(screen.getByRole("button", { name: /pnpm test, completed/ })).toBe(
    step
  );
  expect(step.getAttribute("aria-expanded")).toBe("true");
  expect(
    screen.getByTestId("harness-plain").getAttribute("data-expanded")
  ).toBe("true");
});
