// @vitest-environment jsdom
import {
  act,
  render,
  screen,
  fireEvent,
  cleanup,
} from "@testing-library/react";
import { afterEach, it, expect, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Post } from "./chat-entries";
import { DeliveryIndicator } from "./chat-delivery-meta";
import { block } from "@/test-utils/blocks";
import { ScheduledMessageEntry } from "./scheduled-message-entry";
const live = vi.hoisted(() => ({ data: [] as unknown[] }));
vi.mock("../scheduled-messages", async (original) => ({
  ...(await original<object>()),
  useScheduledMessages: () => ({ data: live.data }),
}));
function renderSchedule(entry: React.ReactElement) {
  const client = new QueryClient();
  return render(entry, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  live.data = [];
});
it("retains recipient, live receipt and context when a system event owns its heading", () => {
  const observation = block({
    author: { kind: "system" },
    toAgentId: "recipient",
    delivered: true,
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Post
        author={{ key: "system", kind: "agent", name: "Dispatch" }}
        at={observation.createdAt}
        grouped={false}
        hideHeader
        side={{ recipientName: "Builder" }}
        deliveryIndicator={<DeliveryIndicator block={observation} />}
        contextLink={<span>Source conversation</span>}
      >
        <p>Observation</p>
      </Post>
    </QueryClientProvider>
  );
  expect(screen.getByText("→ Builder")).toBeTruthy();
  expect(screen.getByTestId("chat-delivery-indicator")).toBeTruthy();
  expect(screen.getByTestId("chat-delivery-slot")).toBeTruthy();
  expect(screen.getByText("Source conversation")).toBeTruthy();
  expect(screen.queryByTestId("chat-post-time")).toBeNull();
});
it("keeps uncertain schedule recovery and Manage visible even with details collapsed", () => {
  renderSchedule(
    <ScheduledMessageEntry
      agentId="a"
      scheduleId="s"
      delivery
      deliveryStatus="uncertain"
      fallbackText="Scheduled message"
      systemEvent={{
        category: "info",
        summary: "Scheduled delivery",
        details: "",
      }}
    />
  );
  const details = screen.getByRole("button", { name: "Scheduled delivery" });
  expect(details.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(details);
  expect(
    screen.getByText("Acceptance unconfirmed · schedule suspended")
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Manage schedule" })).toBeTruthy();
  fireEvent.click(details);
  expect(screen.queryByText("Observation details")).toBeNull();
  expect(screen.queryByText(/Not merge approval/)).toBeNull();
});

const snapshot = {
  title: "Check CI",
  message: "Look at CI",
  intervalSeconds: 3600,
  expiresAt: "2099-01-02T00:00:00.000Z",
  maxDeliveries: 5,
  deliveredCount: 0,
  nextDueAt: "2000-01-01T10:00:00.000Z",
  status: "active" as const,
};
const reminder = () =>
  renderSchedule(
    <ScheduledMessageEntry
      agentId="a"
      scheduleId="s"
      delivery={false}
      fallbackText="Scheduled reminder"
      presentation={snapshot}
      systemEvent={{
        category: "info",
        summary: "Scheduled reminder",
        details: "",
      }}
    />
  );
it("shows the live next delivery time on an active reminder", () => {
  const next = new Date(Date.now() + 3_600_000).toISOString();
  live.data = [{ ...snapshot, id: "s", nextDueAt: next }];
  const view = reminder();
  const time = view.container.querySelector(`time[datetime="${next}"]`);
  expect(time?.closest("span")?.textContent).toMatch(/^Next /);
  expect(time?.getAttribute("title")).toBe(new Date(next).toLocaleString());
  expect(screen.queryByText("Active")).toBeNull();
});
it("never presents a frozen snapshot or past time as the next delivery", () => {
  reminder();
  expect(screen.getByText("Active")).toBeTruthy();
  expect(screen.queryByText(/^Next/)).toBeNull();
  cleanup();
  live.data = [{ ...snapshot, id: "s" }];
  reminder();
  expect(screen.getByText("Active")).toBeTruthy();
  expect(screen.queryByText(/Next/)).toBeNull();
});
it("follows the live status once a reminder is cancelled", () => {
  live.data = [
    {
      ...snapshot,
      id: "s",
      status: "cancelled",
      nextDueAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  ];
  reminder();
  expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
  expect(screen.queryByText(/Next/)).toBeNull();
});
it("drops Next once the due time passes on an idle tab, without a query update", () => {
  vi.useFakeTimers();
  const next = new Date(Date.now() + 60_000).toISOString();
  live.data = [{ ...snapshot, id: "s", nextDueAt: next }];
  reminder();
  expect(screen.getByText(/^Next/)).toBeTruthy();
  act(() => {
    vi.advanceTimersByTime(59_000);
  });
  expect(screen.getByText(/^Next/)).toBeTruthy();
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(screen.queryByText(/Next/)).toBeNull();
  expect(screen.getByText("Active")).toBeTruthy();
  expect(vi.getTimerCount()).toBe(0);
});

const at = "2026-12-16T15:01:00.000Z";
function delivery(intervalSeconds: number | null) {
  return renderSchedule(
    <ScheduledMessageEntry
      agentId="a"
      scheduleId="s"
      delivery
      deliveryStatus="accepted"
      fallbackText="Delivery envelope"
      presentation={{ ...snapshot, intervalSeconds }}
      systemEvent={{
        category: "info",
        summary: "Scheduled delivery",
        details: "",
        at,
      }}
    />
  );
}

it("shows the one-off message and delivery time before opening schedule actions", () => {
  const view = delivery(null);
  const trigger = screen.getByRole("button", { name: /Check CI/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(view.container.querySelector("time")?.dateTime).toBe(at);
  expect(screen.getByText("Look at CI")).toBeTruthy();
  expect(screen.queryByText(/Every|Next/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Manage schedule" })).toBeNull();
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("Check CI")).toBeTruthy();
  expect(screen.getByText("Look at CI")).toBeTruthy();
  expect(screen.getByText("Accepted by agent")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Manage schedule" })).toBeTruthy();
});

it("keeps delivered text while showing the live next run until it passes", () => {
  vi.useFakeTimers();
  const nextDueAt = new Date(Date.now() + 60000).toISOString();
  live.data = [{ ...snapshot, id: "s", message: "Updated", nextDueAt }];
  const view = delivery(3600);
  expect(screen.getByText("Look at CI")).toBeTruthy();
  expect(screen.getByText(/Every 1 hour · Next/)).toBeTruthy();
  expect(view.container.querySelectorAll("time")[1]?.dateTime).toBe(nextDueAt);
  act(() => {
    vi.advanceTimersByTime(60000);
  });
  expect(screen.getByText("Every 1 hour")).toBeTruthy();
  expect(screen.queryByText(/Next/)).toBeNull();
});

it("keeps cadence without advertising a next run from a snapshot or ended schedule", () => {
  delivery(3600);
  expect(screen.getByText("Every 1 hour")).toBeTruthy();
  cleanup();
  live.data = [
    {
      ...snapshot,
      id: "s",
      status: "cancelled",
      nextDueAt: new Date(Date.now() + 60000).toISOString(),
    },
  ];
  delivery(3600);
  expect(screen.getByText("Every 1 hour · Cancelled")).toBeTruthy();
  expect(screen.queryByText(/Next/)).toBeNull();
});

it.each([false, true])(
  "keeps Manage open through acceptance (expanded %s)",
  (expanded) => {
    live.data = [{ ...snapshot, id: "s" }];
    const entry = (status: string) => (
      <ScheduledMessageEntry
        agentId="a"
        scheduleId="s"
        delivery
        deliveryStatus={status}
        fallbackText="Delivery envelope"
        presentation={snapshot}
      />
    );
    const view = renderSchedule(entry("waiting"));
    if (expanded)
      fireEvent.click(screen.getByRole("button", { name: /Check CI/ }));
    fireEvent.click(screen.getByRole("button", { name: "Manage schedule" }));
    const dialog = screen.getByRole("dialog");
    view.rerender(entry("accepted"));
    expect(screen.getByRole("dialog")).toBe(dialog);
  }
);

it.each([
  ["pending", 0, 1, false],
  ["submitting", 0, 1, false],
  ["pending", 0, 2, true],
  ["accepted", 1, 2, true],
] as const)(
  "shows a next run only with capacity after %s (%i of %i accepted)",
  (phase, deliveredCount, maxDeliveries, hasNext) => {
    live.data = [
      {
        ...snapshot,
        id: "s",
        deliveredCount,
        maxDeliveries,
        outstanding: { phase },
        nextDueAt: new Date(Date.now() + 60000).toISOString(),
      },
    ];
    delivery(3600);
    expect(Boolean(screen.queryByText(/Next/))).toBe(hasNext);
  }
);
