// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { Agent } from "@/components/app/types";
import { StopTurnButton } from "./stop-turn-button";

vi.mock("@/lib/api", () => ({ api: vi.fn(async () => ({})) }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const agent = {
  id: "agt_1",
  name: "First agent",
  status: "running",
  currentTurn: { blockId: "turn_1", threadId: null },
} as Agent;
const other = {
  ...agent,
  id: "agt_2",
  name: "Second agent",
  currentTurn: { blockId: "turn_2", threadId: null },
};

function setup(selectedAgentOnly = false) {
  const client = new QueryClient();
  const onError = vi.fn();
  const view = (agents: Agent[]) => (
    <QueryClientProvider client={client}>
      <form>
        <input data-testid="chat-composer-input" />
        <StopTurnButton
          agents={agents}
          selectedAgentId={agent.id}
          selectedAgentOnly={selectedAgentOnly}
          onError={onError}
        />
      </form>
    </QueryClientProvider>
  );
  const rendered = render(view([agent, other]));
  const trigger = screen.getByTestId("chat-stop-turn") as HTMLButtonElement;
  return {
    trigger,
    rerender: (agents: Agent[]) => rendered.rerender(view(agents)),
  };
}

async function openMenu(trigger: HTMLButtonElement) {
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  return screen.findByTestId("chat-stop-agent-agt_2");
}

describe("StopTurnButton focus", () => {
  it("returns focus to the same trigger when the menu collapses to one turn", async () => {
    const { trigger, rerender } = setup();
    const item = await openMenu(trigger);
    item.focus();
    expect(document.activeElement).toBe(item);

    rerender([agent]);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.disabled).toBe(false);
    expect(trigger.getAttribute("aria-haspopup")).toBeNull();

    rerender([agent, other]);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("chat-stop-agent-agt_2")).toBeNull();
  });

  it("moves focus to the composer when the menu collapses to no turns", async () => {
    const { trigger, rerender } = setup();
    const item = await openMenu(trigger);
    item.focus();
    expect(document.activeElement).toBe(item);

    rerender([]);
    const input = screen.getByTestId("chat-composer-input");
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(trigger.disabled).toBe(true);
  });

  it("moves focus to the composer when the remaining Stop is disabled", async () => {
    const { trigger, rerender } = setup();
    await openMenu(trigger);
    fireEvent.click(screen.getByTestId("chat-stop-agent-agt_1"));
    await waitFor(() =>
      expect(screen.queryByTestId("chat-stop-agent-agt_2")).toBeNull()
    );

    const item = await openMenu(trigger);
    item.focus();
    rerender([agent]);

    const input = screen.getByTestId("chat-composer-input");
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(trigger.disabled).toBe(true);
  });
});

describe("StopTurnButton runtime state", () => {
  it("stops active runtime work before a persisted turn appears", async () => {
    const { trigger, rerender } = setup();
    rerender([
      {
        ...agent,
        currentTurn: null,
        inputState: {
          active: true,
          steeringSupported: true,
          interruptSupported: true,
          conversation: null,
        },
      },
    ]);
    expect(trigger.disabled).toBe(false);
    fireEvent.click(trigger);
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith("/api/v1/agents/agt_1/runtime/cancel", {
        method: "POST",
      })
    );
    expect(trigger.disabled).toBe(true);
    rerender([
      {
        ...agent,
        currentTurn: null,
        inputState: {
          active: false,
          steeringSupported: true,
          interruptSupported: true,
          conversation: null,
        },
      },
    ]);
    expect(trigger.disabled).toBe(true);
    rerender([
      {
        ...agent,
        currentTurn: null,
        inputState: {
          active: true,
          steeringSupported: true,
          interruptSupported: true,
          conversation: null,
        },
      },
    ]);
    expect(trigger.disabled).toBe(false);
  });

  it("does not stop a stale persisted turn when the runtime says it is idle", () => {
    const { trigger, rerender } = setup();
    rerender([
      {
        ...agent,
        inputState: {
          active: false,
          steeringSupported: true,
          interruptSupported: true,
          conversation: null,
        },
      },
    ]);
    expect(trigger.disabled).toBe(true);
  });
});

describe("StopTurnButton page scope", () => {
  it.each(["Enter", " "])(
    "allows native %s activation for the page agent",
    async (key) => {
      const { trigger } = setup(true);
      trigger.focus();
      // Native buttons activate on an uncancelled key event. jsdom does not
      // synthesize that click, so check cancellation before dispatching it.
      expect(fireEvent.keyDown(trigger, { key })).toBe(true);
      fireEvent.keyUp(trigger, { key });
      fireEvent.click(trigger);
      await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
      expect(api).toHaveBeenCalledWith("/api/v1/agents/agt_1/runtime/cancel", {
        method: "POST",
      });
      expect(screen.queryByRole("menu")).toBeNull();
    }
  );
  it("stops only the page agent directly while another agent works", async () => {
    const { trigger } = setup(true);
    expect(trigger.getAttribute("aria-haspopup")).toBeNull();
    fireEvent.click(trigger);
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    expect(api).toHaveBeenCalledWith("/api/v1/agents/agt_1/runtime/cancel", {
      method: "POST",
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByText("Second agent")).toBeNull();
    expect(screen.queryByText("current")).toBeNull();
  });
  it("stays disabled when only another agent works", () => {
    const { trigger, rerender } = setup(true);
    rerender([{ ...agent, currentTurn: null }, other]);
    expect(trigger.disabled).toBe(true);
    fireEvent.click(trigger);
    expect(api).not.toHaveBeenCalled();
    expect(screen.queryByText("Second agent")).toBeNull();
    rerender([other]);
    expect(trigger.disabled).toBe(true);
  });
});
