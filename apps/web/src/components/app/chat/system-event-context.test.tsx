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
import { formatDayTime } from "@/lib/format";
import { scheduleTimezone } from "../scheduled-messages";
import { Post } from "./chat-entries";
import { DeliveryIndicator } from "./chat-delivery-meta";
import { block } from "@/test-utils/blocks";
import { ScheduledMessageEntry } from "./scheduled-message-entry";
const live = vi.hoisted(() => ({ data: [] as unknown[] }));
vi.mock("../scheduled-messages", async (original) => ({
  ...(await original<object>()),
  useScheduledMessages: () => ({ data: live.data }),
}));
vi.mock("../scheduled-messages-button", () => ({
  ScheduledMessagesButton: () => <button>Manage</button>,
}));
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
  render(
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
  const details = screen.getByRole("button", { name: /Scheduled delivery/ });
  expect(details.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(details);
  expect(
    screen.getByText("Acceptance unconfirmed · schedule suspended")
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Manage" })).toBeTruthy();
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
  render(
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
  expect(time?.textContent).toBe(
    `${formatDayTime(next)} ${scheduleTimezone(new Date(next))}`
  );
  expect(time?.getAttribute("title")).toBe(new Date(next).toLocaleString());
  expect(screen.queryByText("Active")).toBeNull();
});
it("never presents a frozen snapshot or past time as the next delivery", () => {
  reminder();
  expect(screen.getByText("Active")).toBeTruthy();
  expect(document.querySelector("time")).toBeNull();
  cleanup();
  live.data = [{ ...snapshot, id: "s" }];
  reminder();
  expect(screen.getByText("Active")).toBeTruthy();
  expect(document.querySelector("time")).toBeNull();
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
  expect(document.querySelector("time")).toBeNull();
});
it("drops the time once the due time passes on an idle tab, without a query update", () => {
  vi.useFakeTimers();
  const next = new Date(Date.now() + 60_000).toISOString();
  live.data = [{ ...snapshot, id: "s", nextDueAt: next }];
  reminder();
  expect(document.querySelector("time")).toBeTruthy();
  act(() => {
    vi.advanceTimersByTime(59_000);
  });
  expect(document.querySelector("time")).toBeTruthy();
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(document.querySelector("time")).toBeNull();
  expect(screen.getByText("Active")).toBeTruthy();
  expect(vi.getTimerCount()).toBe(0);
});

it("previews one line and expands for the full message and management", () => {
  const message = "Review open pull requests.\nFlag missing approvals.";
  live.data = [
    { ...snapshot, id: "s", message, intervalSeconds: 1800, maxDeliveries: 6 },
  ];
  reminder();
  const trigger = screen.getByRole("button", {
    name: /Scheduled reminder Check CI/,
  });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByText("Every 30 min · Up to 6 runs")).toBeTruthy();
  expect(screen.getByText(/Review open/).classList.contains("truncate")).toBe(
    true
  );
  expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByText(/Review open/).textContent).toBe(message);
  expect(screen.getByRole("button", { name: "Manage" })).toBeTruthy();
  fireEvent.click(trigger);
  expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
});

it("updates a one-off from Tomorrow to Today at local midnight without showing cadence", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 16, 23, 59, 59));
  const nextDueAt = new Date(2026, 11, 17, 9).toISOString();
  live.data = [
    {
      ...snapshot,
      id: "s",
      intervalSeconds: null,
      maxDeliveries: 1,
      nextDueAt,
    },
  ];
  reminder();
  expect(screen.getByText(/^Tomorrow at/)).toBeTruthy();
  expect(screen.queryByText(/Every|Up to/)).toBeNull();
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(screen.getByText(/^Today at/)).toBeTruthy();
});

it.each([
  ["pending", 0, 1, false],
  ["submitting", 0, 1, false],
  ["pending", 0, 2, true],
  ["accepted", 1, 2, true],
] as const)(
  "only shows an eligible next run with %s and %i of %i accepted",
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
    const view = reminder();
    expect(Boolean(view.container.querySelector("time"))).toBe(hasNext);
  }
);

it("renders accepted deliveries as a compact expandable receipt with a one-line preview", () => {
  const message = "Review open pull requests.\nFlag missing approvals.";
  render(
    <ScheduledMessageEntry
      agentId="a"
      scheduleId="s"
      delivery
      deliveryStatus="accepted"
      fallbackText="Scheduled message"
      presentation={{ ...snapshot, message }}
      systemEvent={{
        category: "info",
        summary: "Scheduled delivery",
        details: "",
      }}
    />
  );
  const trigger = screen.getByRole("button", {
    name: /Scheduled delivery Check CI/,
  });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByText("Delivered to agent")).toBeTruthy();
  expect(screen.getByText(/Review open/).classList.contains("truncate")).toBe(
    true
  );
  expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByText(/Review open/).textContent).toBe(message);
  expect(screen.getByRole("button", { name: "Manage" })).toBeTruthy();
});
