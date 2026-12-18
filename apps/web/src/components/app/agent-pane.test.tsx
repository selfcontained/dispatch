import { localAgentPlacement } from "@/test-utils/__fixtures__/agent-placement";
// @vitest-environment jsdom
vi.mock(
  "@/components/app/chat/composer-input",
  () => import("@/test-utils/composer-input")
);
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Agent } from "@/components/app/types";
import { chatDraftAtomFamily } from "@/lib/store";

import { AgentPane, ChatFiltersButton } from "./agent-pane";

// Strip the animation layer so the pane's own DOM is what the tests read.
vi.mock("framer-motion", async (importOriginal) => {
  const { createFramerMotionMock } =
    await import("@/test-utils/framer-motion-mock");
  return createFramerMotionMock(importOriginal);
});

// The chat pane's data layer is covered in chat-pane.test; here it is inert
// so the pane's hosting decisions — what is mounted, hidden, active — can
// be read straight off the DOM.
vi.mock("@/hooks/use-stream", () => ({
  useStreamFeedSelect: () => ({ data: [] }),
  useStreamFeed: () => ({
    entries: [],
    unreadCount: 0,
    hasOlder: false,
    isLoading: false,
    isFetchingOlder: false,
    error: null,
    loadOlder: vi.fn(),
    refetch: vi.fn(),
  }),
  usePostBlock: () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
    variables: undefined,
  }),
  useAnswerQuestion: () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
    variables: undefined,
  }),
  useSubmitForm: () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
    variables: undefined,
  }),
  useRetryDelivery: () => ({
    mutate: vi.fn(),
    isPending: false,
    variables: undefined,
  }),
  useRetryTurn: () => ({
    mutate: vi.fn(),
    isPending: false,
    variables: undefined,
  }),
  useResendAfterSignIn: () => ({
    mutate: vi.fn(),
    isPending: false,
    variables: undefined,
  }),
  useSetBlockState: () => ({
    mutate: vi.fn(),
    isPending: false,
    variables: undefined,
  }),
  useMarkStreamRead: () => vi.fn(),
  // One mutate for the whole file: the feed's rows are memoised on a context
  // built from it.
  useToggleReaction: (() => {
    const mutate = vi.fn();
    return () => ({ mutate });
  })(),
}));
vi.mock("@/components/ui/markdown-mermaid", () => ({
  MermaidBlock: () => null,
}));
vi.mock("@/components/ui/markdown-mermaid-theme", () => ({
  useMermaidTheme: () => "default",
}));

function agentNamed(id: string): Agent {
  return {
    id,
    name: `agent ${id}`,
    status: "running",
    placement: localAgentPlacement,
    cwd: "/tmp",
    worktreePath: null,
    worktreeBranch: null,
    agentArgs: [],
    model: null,
    fullAccess: false,
    filesDir: null,
    createdAt: "2026-09-02T09:00:00.000Z",
    updatedAt: "2026-09-02T10:00:00.000Z",
  };
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
}

type PaneProps = Parameters<typeof AgentPane>[0];

function paneProps(overrides: Partial<PaneProps> = {}): PaneProps {
  return {
    agentId: "agt_a",
    agent: agentNamed("agt_a"),
    active: true,
    header: true,
    openLightbox: vi.fn(),
    isMobile: false,
    ...overrides,
  };
}

function renderPane(overrides: Partial<PaneProps> = {}) {
  const props = paneProps(overrides);
  const view = render(<AgentPane {...props} />, { wrapper });
  return { ...view, props };
}

beforeEach(() => {
  // jsdom has no scrollTo; the chat pane pins the feed to the bottom with it.
  Element.prototype.scrollTo = vi.fn();
  window.localStorage.clear();
  chatDraftAtomFamily.remove("agt_a");
  chatDraftAtomFamily.remove("agt_b");
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => "blob:preview"),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ChatFiltersButton", () => {
  it("ignores the retired child preference and offers only current chat options", () => {
    localStorage.setItem("dispatch:chatShowChildAgents", "false");
    render(<ChatFiltersButton />);
    fireEvent.click(screen.getByTestId("chat-filters-trigger"));
    const progress = screen.getByRole("switch", {
      name: "Show progress text",
    });
    expect(progress.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(progress);
    expect(localStorage.getItem("dispatch:chatShowProgressText")).toBe("true");
    const background = screen.getByRole("switch", {
      name: "Show background turns",
    });
    expect(background.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(background);
    expect(background.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(background);
    expect(progress.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(progress);
    expect(
      screen.queryByRole("switch", { name: "Show child messages" })
    ).toBeNull();
    expect(
      screen.getByRole("switch", { name: "Your last message" })
    ).toBeTruthy();
    expect(
      screen.getByTestId("chat-filters-trigger").getAttribute("aria-label")
    ).toBe("Chat options");
  });

  it("resizes the stream in bounded steps, keeps the draft mounted and resets", () => {
    renderPane();
    const feed = screen.getByTestId("chat-feed");
    const editor = screen.getByTestId("chat-composer-input");
    const gear = screen.getByTestId("chat-filters-trigger");
    fireEvent.click(gear);
    const smaller = screen.getByRole("button", {
      name: "Decrease stream text size",
    });
    const larger = screen.getByRole("button", {
      name: "Increase stream text size",
    });
    const expectSize = (label: string, value: number) => {
      expect(
        within(screen.getByTestId("chat-filters-popover")).getByText(label)
      ).toBeTruthy();
      expect(feed.dataset.streamTextSize).toBe(String(value));
      expect(screen.getByTestId("chat-composer-input")).toBe(editor);
      expect(editor.closest("[data-stream-text-size]")).toBeNull();
    };
    expectSize("Default", 14);
    fireEvent.click(smaller);
    expect(smaller.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(smaller);
    expectSize("Small", 12);
    expect(
      screen.queryByRole("switch", { name: "Your last message" })
    ).toBeNull();
    fireEvent.click(larger);
    expectSize("Default", 14);
    fireEvent.click(larger);
    expectSize("Large", 18);
    fireEvent.click(larger);
    expect(larger.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(larger);
    expectSize("Extra large", 22);
    expect(localStorage.getItem("dispatch:streamTextSize")).toBe("22");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.click(gear);
    expect(
      screen.getByRole("switch", { name: "Your last message" })
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expectSize("Default", 14);
    expect(localStorage.getItem("dispatch:streamTextSize")).toBe("14");
  });

  it("keeps the filter a compact control with a touch target", () => {
    render(<ChatFiltersButton />);
    const trigger = screen.getByTestId("chat-filters-trigger");

    expect(trigger.className).toContain("size-7");
    expect(trigger.className).toContain("pointer-coarse:size-11");
    expect(trigger.className).toContain("[&>svg]:size-icon-md");
  });
});

describe("AgentPane", () => {
  it("shows the agent's name, the filters and the chat pane", () => {
    renderPane();
    expect(
      within(screen.getByTestId("agent-pane-header")).getByText("agent agt_a")
    ).toBeTruthy();
    expect(screen.getByTestId("chat-filters-trigger")).toBeTruthy();
    expect(screen.getByTestId("chat-pane")).toBeTruthy();
    expect(screen.queryByTestId("agent-view-toggle")).toBeNull();
    expect(screen.queryByTestId("agent-pane-console")).toBeNull();
  });

  it("leaves the header to the split pane when asked", () => {
    renderPane({ header: false });
    expect(screen.queryByTestId("chat-filters-trigger")).toBeNull();
    expect(screen.queryByTestId("agent-pane-header")).toBeNull();
    expect(screen.getByTestId("chat-pane")).toBeTruthy();
  });

  it("remounts the chat pane per agent", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(0), 16)
    );
    vi.stubGlobal("cancelAnimationFrame", window.clearTimeout);
    const { rerender, props } = renderPane();
    const first = screen.getByTestId("chat-pane");
    rerender(
      <AgentPane {...props} agentId="agt_b" agent={agentNamed("agt_b")} />
    );
    expect(screen.getByText("agent agt_b")).toBeTruthy();
    expect(screen.getByTestId("agent-chat-opening")).toBeTruthy();
    expect(screen.queryByTestId("chat-pane")).toBeNull();
    act(() => vi.advanceTimersByTime(17));
    expect(screen.getByTestId("chat-pane")).not.toBe(first);
    expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  });

  it("does not take focus while the pane is inactive", () => {
    renderPane({ active: false });
    expect(document.activeElement).not.toBe(
      screen.getByTestId("chat-composer-input")
    );
  });
});
