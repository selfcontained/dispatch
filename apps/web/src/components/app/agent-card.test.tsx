import { localAgentPlacement } from "@/test-utils/__fixtures__/agent-placement";
// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { waitFor } from "@/test-utils/wait-for";
import type { ReactElement, ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-projects", () => ({
  useProjects: () => ({ data: [] }),
  useProjectScope: () => ({
    projectId: null,
    project: undefined,
    projects: [],
  }),
}));

import type { StreamEntry } from "@dispatch/shared";

import type { Agent } from "@/components/app/types";
import { TooltipProvider } from "@/components/ui/tooltip";
import { hintText } from "@/test-utils/hint";

import {
  recordTurnLabel,
  refreshTurnLabels,
} from "@/hooks/use-agent-turn-label";

import { upcomingSchedulesKey } from "./scheduled-messages";
import { AgentCard, type AgentCardProps } from "./agent-card";

// The card renders its real header/status/details/actions children — the point
// of these tests is that the four-file split (#803) keeps passing each child
// the props it needs. Only the HTTP seam is mocked.
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
const chatUnread = vi.hoisted(() => ({
  value: { unread: 0, pendingQuestions: 0 },
}));
// The chat badge has its own query; keep it out of this file's api spy.
vi.mock("@/hooks/use-chat-unread-summary", () => ({
  useAgentChatUnread: () => chatUnread.value,
}));

// Animations are replaced with plain elements so collapse/expand is synchronous;
// otherwise AnimatePresence's exit animation leaves the old subtree mounted for
// an indeterminate number of frames and assertions race it.
vi.mock("framer-motion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("framer-motion")>();
  const React = await import("react");
  const MOTION_ONLY_PROPS = new Set([
    "layout",
    "layoutId",
    "initial",
    "animate",
    "exit",
    "transition",
    "variants",
  ]);
  // One component per tag: a fresh component type on every access would
  // remount the subtree on each render and drop its state (an open menu).
  const byTag = new Map<string, unknown>();
  const motion = new Proxy(
    {},
    {
      get: (_target, tag: string) => {
        if (!byTag.has(tag))
          byTag.set(
            tag,
            React.forwardRef<HTMLElement, Record<string, unknown>>(
              (props, ref) => {
                const domProps = Object.fromEntries(
                  Object.entries(props).filter(
                    ([key]) => !MOTION_ONLY_PROPS.has(key)
                  )
                );
                return React.createElement(tag, { ...domProps, ref });
              }
            )
          );
        return byTag.get(tag);
      },
    }
  );
  return {
    ...actual,
    motion,
    AnimatePresence: ({ children }: { children?: ReactNode }) => children,
  };
});

const { api } = await import("@/lib/api");
const apiMock = vi.mocked(api);

const AGENT_ID = "agt_parent";

let writeText: ReturnType<typeof vi.fn>;

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT_ID,
    name: "worker-1",
    type: "claude",
    status: "running",
    placement: localAgentPlacement,
    cwd: "/repo/app",
    worktreePath: null,
    worktreeBranch: null,
    agentArgs: [],
    model: null,
    fullAccess: false,
    filesDir: null,
    createdAt: "2026-07-15T12:00:00.000Z",
    updatedAt: "2026-07-15T12:00:00.000Z",
    ...overrides,
  };
}

function makeChild(overrides: Partial<Agent> = {}): Agent {
  return makeAgent({
    id: "agt_child",
    name: "security-review-abc123",
    persona: "security-review",
    parentAgentId: AGENT_ID,
    role: "review",
    ...overrides,
  });
}

/** A `stream.entry` for one of this agent's turns that ran one command. */
function turnEntry({
  settled,
  running = false,
  blockId = "blk_turn",
  agentId = AGENT_ID,
}: {
  settled: boolean;
  running?: boolean;
  blockId?: string;
  agentId?: string;
}): StreamEntry {
  const at = "2026-07-15T12:00:00.000Z";
  return {
    type: "block",
    id: blockId,
    at,
    block: {
      id: blockId,
      streamId: agentId,
      threadId: null,
      author: { kind: "agent", agentId },
      toAgentId: null,
      kind: "text",
      text: "",
      origin: "turn",
      attachments: [],
      createdAt: at,
      updatedAt: at,
      turn: {
        type: "turn",
        id: "turn_1",
        agentId,
        at,
        updatedAt: at,
        prompt: { text: "go" },
        trace: {
          startedAt: at,
          steps: [
            {
              id: "s1",
              kind: "execute",
              label: "Bash",
              status: running ? "running" : "ok",
              startedAt: at,
              detail: { input: { command: "pnpm test" } },
            },
          ],
        },
        result: null,
        settled,
        interrupted: false,
      },
    },
  } as unknown as StreamEntry;
}

function wrap(client: QueryClient, node: ReactElement): ReactElement {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TooltipProvider>{node}</TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function baseProps(agent: Agent): AgentCardProps {
  return {
    agent,
    agents: [agent],
    childAgents: [],
    selectedAgentId: null,
    expandedAgentId: null,
    // Mirrors the real mapper in hooks/use-agents.ts: anything that is not
    // running or creating reads as stopped — archiving included. A looser stub
    // here would let the `status !== "archiving"` half of the resume guards go
    // untested.
    agentVisualState: (a) =>
      a.status !== "running" && a.status !== "creating" ? "stopped" : "active",
    borderForAgentState: (state) => `border-state-${state}`,
    toggleAgentDetails: vi.fn(),
    isFullAccessEnabled: (a) => a.fullAccess,
    closeAgent: vi.fn(),
    openAgent: vi.fn().mockResolvedValue(undefined),
    startAgent: vi.fn().mockResolvedValue(undefined),
    setDeleteTarget: vi.fn(),
    setDeleteConfirmOpen: vi.fn(),
    setStopTarget: vi.fn(),
    setStopConfirmOpen: vi.fn(),
    enabledAgentTypes: ["claude", "codex"],
    enabledIdes: ["vscode"],
  };
}

function renderCard(overrides: Partial<AgentCardProps> = {}) {
  const props: AgentCardProps = {
    ...baseProps(overrides.agent ?? makeAgent()),
    ...overrides,
  };
  // One client for the whole render+rerender cycle so a rerender doesn't drop
  // the query cache and refetch.
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(wrap(client, <AgentCard {...props} />));
  return {
    props,
    rerender: (next: Partial<AgentCardProps> = {}) =>
      view.rerender(wrap(client, <AgentCard {...props} {...next} />)),
  };
}

function card(agentId = AGENT_ID): HTMLElement {
  return screen.getByTestId(`agent-card-${agentId}`);
}

/** Opens the expanded card's ⋯ menu (a dropdown under a fine pointer). */
async function openActions(agentId = AGENT_ID): Promise<void> {
  fireEvent.keyDown(screen.getByTestId(`agent-more-${agentId}`), {
    key: "ArrowDown",
  });
  await screen.findByRole("menu");
}

function action(key: string): HTMLElement {
  return screen.getByTestId(`agent-action-${key}`);
}

beforeEach(() => {
  chatUnread.value = { unread: 0, pendingQuestions: 0 };
  // Two source-defined windows (the 1.5s rename re-arm, the 2s copy
  // confirmation) are asserted inside, so time is driven explicitly rather than
  // by the wall clock. shouldAdvanceTime keeps React's own scheduling alive.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  apiMock.mockReset();
  apiMock.mockImplementation(async (url: string) => {
    if (url.startsWith("/api/v1/personas")) return { personas: [] };
    if (url.includes("/diff-stats")) return { diffStats: null };
    return {};
  });
  // jsdom implements none of these: DiffStatBadge reads matchMedia, the persona
  // launcher's cmdk list observes its own size and scrolls the active option
  // into view, and useCopyText prefers the Clipboard API. Stubbed through vi so
  // they are restored even if the config ever drops per-file isolation.
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  );
  // jsdom does not define scrollIntoView at all, so there is nothing to spy on
  // — it has to be added, then removed again below.
  Element.prototype.scrollIntoView = vi.fn();
  // Defined rather than stubbed wholesale: navigator's properties live on the
  // prototype, so replacing the object would drop userAgent and friends.
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard");
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

describe("AgentCard state and selection", () => {
  it("neutralizes the parent's visual state and selection while a child is connected", () => {
    const child = makeChild();
    const { rerender } = renderCard({
      childAgents: [child],
      selectedAgentId: AGENT_ID,
      connectedAgentId: child.id,
    });

    // The parent is "active" and selected on paper, but the connected child owns
    // the terminal, so the card must not claim either.
    expect(card().className).toContain("border-state-idle");
    expect(card().className).not.toContain("border-state-active");
    expect(card().className).not.toContain("bg-surface-hover");

    // Positive control: same props minus the connected child.
    rerender({ connectedAgentId: null });
    expect(card().className).toContain("border-state-active");
    expect(card().className).toContain("bg-surface-hover");
  });

  it("dims stopped cards, still opens their Chat on row click, and offers resume", () => {
    const { props } = renderCard({ agent: makeAgent({ status: "stopped" }) });

    expect(card().className).toContain("opacity-60");

    // A stopped agent's Chat history stays readable.
    fireEvent.click(screen.getByTestId(`agent-session-name-${AGENT_ID}`));
    expect(props.openAgent).toHaveBeenCalledWith(props.agent);

    fireEvent.click(screen.getByRole("button", { name: "Resume session" }));
    expect(props.startAgent).toHaveBeenCalledWith(props.agent);
  });
});

describe("AgentCard pin controls", () => {
  it.each(["standard", "review"] as const)(
    "pins %s cards from the menu without opening, expanding or closing the narrow drawer",
    async (role) => {
      const onTogglePin = vi.fn();
      const onRequestClose = vi.fn();
      const child = makeChild();
      const { props, rerender } = renderCard({
        agent: makeAgent({ role }),
        expandedAgentId: AGENT_ID,
        childAgents: [child],
        onTogglePin,
        onRequestClose,
        closeOnSessionAction: true,
      });
      await openActions();
      expect(action("pin").textContent).toContain("Pin to top");
      fireEvent.click(action("pin"));
      expect(onTogglePin).toHaveBeenCalledWith(AGENT_ID);
      expect(props.openAgent).not.toHaveBeenCalled();
      expect(props.closeAgent).not.toHaveBeenCalled();
      expect(props.toggleAgentDetails).not.toHaveBeenCalled();
      expect(onRequestClose).not.toHaveBeenCalled();

      rerender({ isPinned: true });
      await openActions();
      expect(action("pin").textContent).toContain("Unpin");
      fireEvent.click(action("pin"));
      expect(onTogglePin).toHaveBeenCalledTimes(2);
      rerender({ isPinned: true, expandedAgentId: null });
      expect(screen.getByRole("img", { name: "Pinned session" })).toBeTruthy();
    }
  );
});

describe("AgentCardHeader wiring", () => {
  it("keeps pending input informational while preserving selection and keyboard controls", () => {
    chatUnread.value = { unread: 0, pendingQuestions: 2 };
    const { props, rerender } = renderCard();
    const indicator = screen.getByRole("img", { name: "Needs your input" });
    fireEvent.click(indicator);
    expect(props.openAgent).toHaveBeenCalledWith(props.agent);
    fireEvent.keyDown(indicator, { key: "Enter" });
    fireEvent.keyDown(indicator, { key: " " });
    expect(props.openAgent).toHaveBeenCalledTimes(1);
    const expand = screen.getByTestId(`agent-expand-toggle-${AGENT_ID}`);
    expect(expand.tagName).toBe("BUTTON");
    fireEvent.click(expand); // Native buttons dispatch click for keyboard activation.
    expect(props.toggleAgentDetails).toHaveBeenCalledWith(AGENT_ID);
    expect(props.openAgent).toHaveBeenCalledTimes(1);
    rerender({ connectedAgentId: AGENT_ID });
    fireEvent.click(screen.getByRole("img", { name: "Needs your input" }));
    expect(props.closeAgent).toHaveBeenCalledOnce();
  });

  it("attaches on row click, and detaches + collapses when already connected", () => {
    const { props, rerender } = renderCard();

    fireEvent.click(screen.getByTestId(`agent-session-name-${AGENT_ID}`));
    expect(props.openAgent).toHaveBeenCalledWith(props.agent);
    expect(props.closeAgent).not.toHaveBeenCalled();

    rerender({ connectedAgentId: AGENT_ID, expandedAgentId: AGENT_ID });
    fireEvent.click(screen.getByTestId(`agent-session-name-${AGENT_ID}`));
    expect(props.closeAgent).toHaveBeenCalledTimes(1);
    expect(props.toggleAgentDetails).toHaveBeenCalledWith(AGENT_ID);
    expect(props.openAgent).toHaveBeenCalledTimes(1);
  });

  it("does not attach when the click lands on a control inside the row", () => {
    const { props } = renderCard();

    fireEvent.click(screen.getByTestId(`agent-expand-toggle-${AGENT_ID}`));

    expect(props.toggleAgentDetails).toHaveBeenCalledWith(AGENT_ID);
    expect(props.openAgent).not.toHaveBeenCalled();
  });

  it("detaches a connected child when the card is collapsed", () => {
    const child = makeChild();
    const { props } = renderCard({
      childAgents: [child],
      expandedAgentId: AGENT_ID,
      connectedAgentId: child.id,
    });

    fireEvent.click(screen.getByTestId(`agent-expand-toggle-${AGENT_ID}`));

    expect(props.closeAgent).toHaveBeenCalledTimes(1);
    expect(props.toggleAgentDetails).toHaveBeenCalledWith(AGENT_ID);
  });

  it("offers the rename prompt only for running, still-default session names", async () => {
    // id ends in "parent", so the server-assigned default name is agent-parent.
    renderCard({ agent: makeAgent({ name: "agent-parent" }) });

    const button = screen.getByTestId(`agent-prompt-rename-${AGENT_ID}`);
    // Flush the POST's promise chain without letting any timer run.
    await act(async () => {
      fireEvent.click(button);
    });

    expect(apiMock).toHaveBeenCalledWith(
      `/api/v1/agents/${AGENT_ID}/prompt-rename`,
      { method: "POST" }
    );
    // Re-arming is delayed, so the button stays disabled after the request has
    // already settled — that is what stops a double click firing twice.
    expect(button).toHaveProperty("disabled", true);

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(button).toHaveProperty("disabled", false);
    expect(
      apiMock.mock.calls.filter(([url]) =>
        String(url).endsWith("/prompt-rename")
      )
    ).toHaveLength(1);
  });

  it("keeps session controls and rename for a task persona", () => {
    renderCard({
      agent: makeAgent({
        name: "agent-parent",
        persona: "builder",
        role: "standard",
      }),
      expandedAgentId: AGENT_ID,
    });
    expect(screen.getByTestId(`agent-prompt-rename-${AGENT_ID}`)).toBeTruthy();
    expect(screen.getByTestId(`agent-archive-${AGENT_ID}`)).toBeTruthy();
    expect(screen.getByTestId(`agent-more-${AGENT_ID}`)).toBeTruthy();
  });

  // The `startsWith("job-")` guard in hasDefaultSessionName is unreachable — a
  // job- name can never equal the `agent-<id suffix>` default it also requires —
  // so there is no case for it here.
  it.each([
    ["a renamed session", makeAgent({ name: "fix-login-flow" })],
    ["a stopped agent", makeAgent({ name: "agent-parent", status: "stopped" })],
    [
      "a persona agent",
      makeAgent({
        name: "agent-parent",
        persona: "security-review",
        role: "review",
      }),
    ],
  ])("hides the rename prompt for %s", (_label, agent) => {
    renderCard({ agent });
    expect(screen.queryByTestId(`agent-prompt-rename-${AGENT_ID}`)).toBeNull();
  });

  it("keeps an update-interrupted agent waiting to resume without a host-alive claim or countdown", () => {
    const { rerender } = renderCard({
      agent: makeAgent({
        status: "running",
        reconnect: { phase: "waiting", nextRetryAt: null, reason: "update" },
      }),
    });
    expect(screen.getByText("Waiting to resume")).toBeTruthy();
    expect(hintText(screen.getByText("Waiting to resume"))).toBe(
      "Resumes after the Local runner recovers."
    );
    expect(screen.queryByText("Checking soon")).toBeNull();
    rerender({ agent: makeAgent({ status: "running", reconnect: null }) });
    expect(screen.queryByText("Waiting to resume")).toBeNull();
  });

  it("shows an agent the usage limit stopped, with the engine's reset, in the status line", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-09T13:11:00.000Z"));
    try {
      const { rerender } = renderCard({
        agent: makeAgent({
          status: "running",
          activity: "blocked",
          usageLimit: { resetsAt: "2026-12-09T17:18:00.000Z" },
        }),
      });
      const line = screen.getByTestId(`agent-status-line-${AGENT_ID}`);
      expect(line.textContent).toBe("Usage limitresets in 4h 7m");
      expect(hintText(screen.getByText("Usage limit"))).toBe(
        "Blocked by usage limit · resets in 4h 7m"
      );
      rerender({
        agent: makeAgent({
          status: "running",
          activity: "blocked",
          usageLimit: { resetsAt: null },
        }),
      });
      expect(
        screen.getByTestId(`agent-usage-limit-${AGENT_ID}`).textContent
      ).toBe("Usage limit");
      rerender({ agent: makeAgent({ status: "running", usageLimit: null }) });
      expect(screen.queryByText("Usage limit")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("badges agents that need attention, come from a job, or are updaters", () => {
    const { rerender } = renderCard({
      agent: makeAgent({ status: "error", lastError: "tmux session died" }),
    });
    expect(hintText(screen.getByText("Attention"))).toBe("tmux session died");
    expect(screen.queryByText("Job")).toBeNull();

    rerender({
      agent: makeAgent({
        status: "running",
        lastError: "Agent host is alive, but Dispatch cannot reconnect yet.",
        reconnect: {
          phase: "waiting",
          nextRetryAt: new Date(Date.now() + 30_000).toISOString(),
        },
      }),
    });
    expect(screen.queryByText("Attention")).toBeNull();
    expect(screen.getByText("Reconnecting")).toBeTruthy();
    expect(screen.getByText(/Next try in \d+s/)).toBeTruthy();
    expect(screen.queryByText("Last error")).toBeNull();

    rerender({
      agent: makeAgent({
        status: "running",
        lastError: "Agent host is alive, but Dispatch cannot reconnect yet.",
        reconnect: { phase: "trying", nextRetryAt: null },
      }),
    });
    expect(screen.getByText("Trying now")).toBeTruthy();

    rerender({
      agent: makeAgent({
        name: "job-nightly",
        jobRun: {
          continuationEnabled: false,
          iteration: null,
          maxIterations: null,
        },
      }),
    });
    expect(screen.getByText("Job")).toBeTruthy();
    expect(screen.queryByText("Attention")).toBeNull();
  });

  it("labels loop-job agents and describes their iteration cap", async () => {
    const { rerender } = renderCard({
      agent: makeAgent({
        name: "job-nightly",
        jobRun: {
          continuationEnabled: true,
          iteration: 3,
          maxIterations: 5,
        },
      }),
    });
    const loopBadge = screen.getByText("Loop");
    expect(screen.queryByText("Job")).toBeNull();

    expect(hintText(loopBadge)).toBe("Loop iteration 3 of 5");

    rerender({
      agent: makeAgent({
        name: "job-nightly",
        jobRun: {
          continuationEnabled: true,
          iteration: 2,
          maxIterations: null,
        },
      }),
    });
    expect(hintText(screen.getByText("Loop"))).toBe("Loop iteration 2");
  });
});

describe("AgentCardStatus wiring", () => {
  function activity(): HTMLElement | null {
    return screen.queryByTestId(`agent-activity-${AGENT_ID}`);
  }

  it("shows lifecycle progress while setting up and archiving", () => {
    const { rerender } = renderCard({
      agent: makeAgent({ status: "creating", setupPhase: "deps" }),
    });
    expect(screen.getByText("Starting…")).toBeTruthy();
    expect(activity()).toBeNull();
    // The phase detail lives in the stream's workspace block, not here.
    expect(screen.queryByText("Installing dependencies…")).toBeNull();

    rerender({
      agent: makeAgent({
        status: "archiving",
        archivePhase: "worktree-cleanup",
      }),
    });
    expect(screen.getByText("Removing worktree…")).toBeTruthy();
    expect(activity()).toBeNull();

    rerender({ agent: makeAgent({ status: "archiving" }) });
    expect(screen.getByText("Archiving…")).toBeTruthy();

    rerender({ agent: makeAgent({ status: "running" }) });
    expect(screen.queryByText("Archiving…")).toBeNull();
  });

  it("shows no turn step when no active turn is reported", () => {
    const { rerender } = renderCard({
      agent: makeAgent({ status: "stopped", activity: "stopped" }),
    });
    expect(activity()).toBeNull();

    rerender({ agent: makeAgent({ activity: "waiting" }) });
    expect(activity()).toBeNull();

    rerender({ agent: makeAgent({ activity: "blocked" }) });
    expect(activity()).toBeNull();

    rerender({ agent: makeAgent({ activity: "idle" }) });
    expect(activity()).toBeNull();
  });

  it("uses schedules only after lifecycle, reconnect, own and child activity, and follows updates", async () => {
    const client = new QueryClient();
    const nextDueAt = "2026-12-15T19:30:00.000Z";
    client.setQueryData(upcomingSchedulesKey, {
      [AGENT_ID]: { id: "schedule", nextDueAt },
    });
    const child = makeChild({
      currentTurn: { blockId: "blk_child", threadId: null },
    });
    const props = {
      ...baseProps(makeAgent()),
      childAgents: [child],
      agents: [makeAgent(), child],
    };
    const { rerender } = render(wrap(client, <AgentCard {...props} />));
    const fallback = () =>
      screen.queryByTestId(`agent-scheduled-activity-${AGENT_ID}`);
    expect(fallback()?.querySelector("time")?.dateTime).toBe(nextDueAt);
    expect(fallback()?.className).toContain("text-heading-accent-1");
    rerender(
      wrap(
        client,
        <AgentCard {...props} agent={makeAgent({ status: "creating" })} />
      )
    );
    expect(fallback()).toBeNull();
    rerender(
      wrap(
        client,
        <AgentCard {...props} agent={makeAgent({ status: "archiving" })} />
      )
    );
    expect(fallback()).toBeNull();
    rerender(
      wrap(
        client,
        <AgentCard
          {...props}
          agent={makeAgent({
            reconnect: {
              phase: "trying",
              nextRetryAt: null,
            } as Agent["reconnect"],
          })}
        />
      )
    );
    expect(fallback()).toBeNull();
    act(() =>
      recordTurnLabel(client, turnEntry({ settled: false, running: true }))
    );
    rerender(
      wrap(
        client,
        <AgentCard
          {...props}
          agent={makeAgent({
            currentTurn: { blockId: "blk_turn", threadId: null },
          })}
        />
      )
    );
    expect(fallback()).toBeNull();
    act(() =>
      recordTurnLabel(
        client,
        turnEntry({
          settled: false,
          running: true,
          blockId: "blk_child",
          agentId: child.id,
        })
      )
    );
    rerender(wrap(client, <AgentCard {...props} />));
    await waitFor(() =>
      expect(screen.getByTestId(`agent-activity-${child.id}`)).toBeTruthy()
    );
    expect(fallback()).toBeNull();
    act(() =>
      recordTurnLabel(
        client,
        turnEntry({ settled: true, blockId: "blk_child", agentId: child.id })
      )
    );
    await waitFor(() => expect(fallback()).not.toBeNull());
    act(() => client.setQueryData(upcomingSchedulesKey, {}));
    await waitFor(() => expect(fallback()).toBeNull());
  });

  it("keeps the status line's slot when there is nothing to show", () => {
    // The slot stays mounted (with a minimum height) so the card does not
    // grow and shrink as turns start and end.
    const { rerender } = renderCard({
      agent: makeAgent({ activity: "idle" }),
    });
    const slot = screen.getByTestId(`agent-status-line-${AGENT_ID}`);
    expect(slot.className).toContain("min-h-4");
    expect(activity()).toBeNull();

    rerender({ agent: makeAgent({ status: "creating", setupPhase: "deps" }) });
    expect(
      screen.getByTestId(`agent-status-line-${AGENT_ID}`).textContent
    ).toContain("Starting…");
  });

  it("shows what a running turn is doing, from its stream entry", async () => {
    const client = new QueryClient();
    const agent = makeAgent({
      activity: "working",
      currentTurn: { blockId: "blk_turn", threadId: null },
    });
    const { rerender } = render(
      wrap(client, <AgentCard {...baseProps(agent)} />)
    );
    expect(activity()).toBeNull();

    // React Query batches its notifications on a timer.
    act(() => {
      recordTurnLabel(client, turnEntry({ settled: false, running: true }));
    });
    await waitFor(() => expect(activity()?.textContent).toMatch(/bash$/));
    expect(
      activity()?.querySelector('[data-testid="harness-turn-live"]')
    ).toBeTruthy();

    rerender(
      wrap(
        client,
        <AgentCard {...baseProps({ ...agent, activity: "waiting" })} />
      )
    );
    expect(activity()?.textContent).toMatch(/bash$/);

    rerender(
      wrap(
        client,
        <AgentCard {...baseProps({ ...agent, currentTurn: null })} />
      )
    );
    expect(activity()).toBeNull();
    rerender(
      wrap(
        client,
        <AgentCard
          {...baseProps({
            ...agent,
            currentTurn: { blockId: "another_turn", threadId: null },
          })}
        />
      )
    );
    expect(activity()).toBeNull();
    rerender(wrap(client, <AgentCard {...baseProps(agent)} />));
    expect(activity()?.textContent).toMatch(/bash$/);

    // Between steps it says what the turn's own summary row says.
    act(() => {
      recordTurnLabel(client, turnEntry({ settled: false }));
    });
    await waitFor(() => expect(activity()?.textContent).toMatch(/thinking$/));

    act(() => {
      recordTurnLabel(client, turnEntry({ settled: true }));
    });
    await waitFor(() => expect(activity()).toBeNull());
  });

  it("keeps a usage-limited parent's own line over a working sub agent's step", () => {
    const client = new QueryClient();
    const parent = makeAgent({
      activity: "blocked",
      usageLimit: { resetsAt: null },
    });
    const busyChild = makeChild({
      role: "standard",
      persona: null,
      currentTurn: { blockId: "blk_child", threadId: null },
    });
    render(
      wrap(
        client,
        <AgentCard
          {...baseProps(parent)}
          agents={[parent, busyChild]}
          childAgents={[busyChild]}
        />
      )
    );
    act(() => {
      recordTurnLabel(
        client,
        turnEntry({
          settled: false,
          running: true,
          blockId: "blk_child",
          agentId: "agt_child",
        })
      );
    });
    const line = screen.getByTestId(`agent-status-line-${AGENT_ID}`);
    expect(
      line.querySelector(`[data-testid="agent-usage-limit-${AGENT_ID}"]`)
    ).not.toBeNull();
    expect(
      line.querySelector('[data-testid="agent-activity-agt_child"]')
    ).toBeNull();
  });

  it("shows a sub agent the usage limit stopped, collapsed and expanded, without a Reviewing chip", () => {
    const parent = makeAgent();
    const limited = makeChild({
      activity: "blocked",
      usageLimit: { resetsAt: null },
    });
    renderCard({
      agent: parent,
      agents: [parent, limited],
      childAgents: [limited],
      expandedAgentId: AGENT_ID,
    });
    const toggle = screen.getByTestId("sub-agents-toggle");
    expect(toggle.textContent).toContain("1 at usage limit");
    const row = () => screen.getByTestId("sub-agent-row-agt_child");
    expect(
      row().querySelector('[data-testid="agent-usage-limit-agt_child"]')
    ).not.toBeNull();
    expect(row().textContent).not.toContain("Reviewing");
    fireEvent.click(toggle);
    expect(
      row().querySelector('[data-testid="agent-usage-limit-agt_child"]')
    ).not.toBeNull();
  });

  it("counts working and usage-limited sub agents side by side while collapsed", () => {
    const parent = makeAgent();
    const working = makeChild({
      id: "agt_working",
      role: "standard",
      persona: null,
      currentTurn: { blockId: "blk_w", threadId: null },
    });
    const limited = makeChild({
      activity: "blocked",
      usageLimit: { resetsAt: null },
    });
    renderCard({
      agent: parent,
      agents: [parent, working, limited],
      childAgents: [working, limited],
      expandedAgentId: AGENT_ID,
    });
    const toggle = screen.getByTestId("sub-agents-toggle").textContent;
    expect(toggle).toContain("· 1 working");
    expect(toggle).toContain("· 1 at usage limit");
    expect(toggle).not.toContain("idle");
  });

  it("shows the first sub agent with a step while collapsed and idle", async () => {
    const client = new QueryClient();
    const parent = makeAgent();
    // Mid-turn, but with no step to show yet: the next child stands in.
    const quietChild = makeChild({
      id: "agt_quiet",
      persona: "quiet-review",
      currentTurn: { blockId: "blk_quiet", threadId: null },
    });
    const busyChild = makeChild({
      currentTurn: { blockId: "blk_child", threadId: null },
    });
    const props = {
      ...baseProps(parent),
      agents: [parent, quietChild, busyChild],
      childAgents: [quietChild, busyChild],
    };
    const shownChild = () =>
      screen
        .getByTestId(`agent-status-line-${AGENT_ID}`)
        .querySelector('[data-testid^="agent-activity-"]');
    const { rerender } = render(wrap(client, <AgentCard {...props} />));
    act(() => {
      recordTurnLabel(
        client,
        turnEntry({ settled: true, blockId: "blk_quiet", agentId: "agt_quiet" })
      );
      recordTurnLabel(
        client,
        turnEntry({
          settled: false,
          running: true,
          blockId: "blk_child",
          agentId: "agt_child",
        })
      );
    });
    await waitFor(() => expect(shownChild()?.textContent).toMatch(/bash$/));
    expect(shownChild()?.getAttribute("data-testid")).toBe(
      "agent-activity-agt_child"
    );
    expect(screen.queryByTestId("agent-activity-agt_quiet")).toBeNull();
    expect(
      screen.getByTestId(`agent-status-line-${AGENT_ID}`).textContent
    ).not.toContain("security-review");
    expect(activity()).toBeNull();

    // The parent's own step wins once it has one.
    const busyParent = {
      ...parent,
      currentTurn: { blockId: "blk_turn", threadId: null },
    };
    rerender(wrap(client, <AgentCard {...props} agent={busyParent} />));
    act(() => {
      recordTurnLabel(client, turnEntry({ settled: false, running: true }));
    });
    await waitFor(() => expect(activity()?.textContent).toMatch(/bash$/));
    expect(screen.queryByTestId("agent-activity-agt_child")).toBeNull();

    // Expanded cards show the sub agent in its own row instead.
    rerender(wrap(client, <AgentCard {...props} expandedAgentId={AGENT_ID} />));
    expect(
      screen
        .getByTestId(`agent-status-line-${AGENT_ID}`)
        .querySelector('[data-testid="agent-activity-agt_child"]')
    ).toBeNull();
  });

  it("keeps the running turn's step when an older turn is published again", async () => {
    const client = new QueryClient();
    const agent = makeAgent({
      currentTurn: { blockId: "blk_turn", threadId: null },
    });
    render(wrap(client, <AgentCard {...baseProps(agent)} />));
    act(() => {
      recordTurnLabel(client, turnEntry({ settled: false, running: true }));
    });
    await waitFor(() => expect(activity()?.textContent).toMatch(/bash$/));

    // A reaction on an earlier turn republishes that turn's row.
    act(() => {
      recordTurnLabel(
        client,
        turnEntry({ settled: true, blockId: "blk_older" })
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(activity()?.textContent).toMatch(/bash$/);
  });

  it("leaves a new turn to its stream entry once the stream has reported the agent", async () => {
    const client = new QueryClient();
    const agent = makeAgent({
      currentTurn: { blockId: "blk_old", threadId: null },
    });
    const { rerender } = render(
      wrap(client, <AgentCard {...baseProps(agent)} />)
    );
    act(() => {
      recordTurnLabel(client, turnEntry({ settled: true, blockId: "blk_old" }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const turnReads = () =>
      apiMock.mock.calls.filter(([url]) => String(url).endsWith("/turn"))
        .length;
    const before = turnReads();

    // The upsert for a new turn lands before the turn's first entry.
    rerender(
      wrap(
        client,
        <AgentCard
          {...baseProps({
            ...agent,
            currentTurn: { blockId: "blk_turn", threadId: null },
          })}
        />
      )
    );
    act(() => {
      recordTurnLabel(client, turnEntry({ settled: false, running: true }));
    });
    await waitFor(() => expect(activity()?.textContent).toMatch(/bash$/));
    expect(turnReads()).toBe(before);
  });

  it("reads a reported agent's turn again after the stream reconnects", async () => {
    const client = new QueryClient();
    render(
      wrap(
        client,
        <AgentCard
          {...baseProps(
            makeAgent({ currentTurn: { blockId: "blk_turn", threadId: null } })
          )}
        />
      )
    );
    act(() => {
      recordTurnLabel(client, turnEntry({ settled: false, running: true }));
    });
    await waitFor(() => expect(activity()?.textContent).toMatch(/bash$/));

    // Steps ran while the stream was down; the read brings the turn up to date.
    apiMock.mockImplementation(async (url: string) => {
      if (url === `/api/v1/agents/${AGENT_ID}/turn`)
        return { entry: turnEntry({ settled: false }) };
      if (url.startsWith("/api/v1/personas")) return { personas: [] };
      if (url.includes("/diff-stats")) return { diffStats: null };
      return {};
    });
    act(() => refreshTurnLabels(client));
    await waitFor(() => expect(activity()?.textContent).toMatch(/thinking$/));
  });

  it("still has a long step's label when a row mounts minutes into it", async () => {
    const client = new QueryClient();
    // The row is not rendered (a collapsed card) when the step starts.
    recordTurnLabel(client, turnEntry({ settled: false, running: true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6 * 60_000);
    });
    render(
      wrap(
        client,
        <AgentCard
          {...baseProps(
            makeAgent({ currentTurn: { blockId: "blk_turn", threadId: null } })
          )}
        />
      )
    );
    await waitFor(() => expect(activity()?.textContent).toMatch(/bash$/));
  });

  it("lets go of an agent's labels for turns that are over", () => {
    const client = new QueryClient();
    recordTurnLabel(client, turnEntry({ settled: true, blockId: "blk_a" }));
    recordTurnLabel(client, turnEntry({ settled: false, running: true }));
    recordTurnLabel(
      client,
      turnEntry({ settled: false, running: true, blockId: "blk_b" })
    );
    const kept = client
      .getQueryCache()
      .findAll({ queryKey: ["agent-turn-label", AGENT_ID] })
      .map((query) => query.queryKey[2]);
    expect(kept.sort()).toEqual(["blk_b", "blk_turn"]);
  });

  it("keeps a newer turn it read for when the card catches up", async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url === `/api/v1/agents/${AGENT_ID}/turn`)
        return {
          entry: turnEntry({
            settled: false,
            running: true,
            blockId: "blk_new",
          }),
        };
      if (url.startsWith("/api/v1/personas")) return { personas: [] };
      if (url.includes("/diff-stats")) return { diffStats: null };
      return {};
    });
    const client = new QueryClient();
    const agent = makeAgent({
      currentTurn: { blockId: "blk_turn", threadId: null },
    });
    const { rerender } = render(
      wrap(client, <AgentCard {...baseProps(agent)} />)
    );
    await waitFor(() =>
      expect(
        client.getQueryData(["agent-turn-label", AGENT_ID, "blk_new"])
      ).toBe("bash")
    );
    const turnReads = apiMock.mock.calls.filter(([url]) =>
      String(url).endsWith("/turn")
    ).length;
    rerender(
      wrap(
        client,
        <AgentCard
          {...baseProps({
            ...agent,
            currentTurn: { blockId: "blk_new", threadId: null },
          })}
        />
      )
    );
    await waitFor(() => expect(activity()?.textContent).toMatch(/bash$/));
    expect(
      apiMock.mock.calls.filter(([url]) => String(url).endsWith("/turn")).length
    ).toBe(turnReads);
  });

  it("reads a turn already running when the card mounts", async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url === `/api/v1/agents/${AGENT_ID}/turn`)
        return { entry: turnEntry({ settled: false, running: true }) };
      if (url.startsWith("/api/v1/personas")) return { personas: [] };
      if (url.includes("/diff-stats")) return { diffStats: null };
      return {};
    });
    const client = new QueryClient();
    render(
      wrap(
        client,
        <AgentCard
          {...baseProps(
            makeAgent({ currentTurn: { blockId: "blk_turn", threadId: null } })
          )}
        />
      )
    );
    await waitFor(() => expect(activity()?.textContent).toMatch(/bash$/));
  });
});

describe("AgentCard avatars", () => {
  it("gives the card the stream's avatar with no number, and sub agents their seats", () => {
    const first = makeChild({
      id: "agt_child_1",
      createdAt: "2026-07-15T12:01:00.000Z",
    });
    const second = makeChild({
      id: "agt_child_2",
      createdAt: "2026-07-15T12:02:00.000Z",
    });
    const parent = makeAgent();
    renderCard({
      agent: parent,
      agents: [parent, second, first],
      childAgents: [first, second],
      expandedAgentId: AGENT_ID,
    });

    const avatar = screen.getByTestId(`agent-avatar-${AGENT_ID}`);
    expect(avatar.getAttribute("data-seat")).toBeNull();
    expect(avatar.textContent).toBe("");
    fireEvent.click(screen.getByTestId("sub-agents-toggle"));
    // Numbered as the stream numbers them: the root is seat 1.
    expect(
      screen
        .getByTestId("sub-agent-avatar-agt_child_1")
        .getAttribute("data-seat")
    ).toBe("2");
    expect(
      screen
        .getByTestId("sub-agent-avatar-agt_child_2")
        .getAttribute("data-seat")
    ).toBe("3");
  });

  it("shows the engine and model in the expanded card", () => {
    const { rerender } = renderCard({
      agent: makeAgent({ model: "claude-opus-5-5" }),
    });
    expect(screen.queryByText("claude-opus-5-5")).toBeNull();

    rerender({ expandedAgentId: AGENT_ID });
    expect(screen.getByText("claude-opus-5-5")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Engine" })).toBeTruthy();
  });
});

describe("AgentCardDetails wiring", () => {
  const worktreeAgent = makeAgent({
    cwd: "/repo/.dispatch/worktrees/worker-1",
    baseBranch: "develop",
    gitContext: {
      repoRoot: "/repo",
      branch: "agt/worker-1",
      worktreePath: "/repo/.dispatch/worktrees/worker-1",
      worktreeName: "worker-1",
      isWorktree: true,
    },
  });

  it("shows base and working branch for worktree agents, working dir otherwise", () => {
    const { rerender } = renderCard({
      agent: worktreeAgent,
      expandedAgentId: AGENT_ID,
    });

    expect(screen.getByTitle("Base branch: develop")).toBeTruthy();
    expect(screen.getByTitle("Working branch: agt/worker-1")).toBeTruthy();
    expect(screen.queryByTitle("/repo/app")).toBeNull();

    rerender({ agent: makeAgent() });
    expect(screen.queryByTitle("Base branch: develop")).toBeNull();
    expect(screen.getByTitle("/repo/app")).toBeTruthy();
  });

  it("only labels restricted access in sidebar details", () => {
    const { rerender } = renderCard({
      agent: makeAgent({ fullAccess: true }),
      expandedAgentId: AGENT_ID,
    });
    expect(screen.queryByText("Full access")).toBeNull();
    expect(screen.queryByText("Restricted access")).toBeNull();

    rerender({ agent: makeAgent({ fullAccess: false }) });
    expect(screen.queryByText("Full access")).toBeNull();
    expect(screen.getByText("Restricted access")).toBeTruthy();
    expect(screen.queryByText("Sandboxed")).toBeNull();
  });

  it("copies the worktree path from the menu", async () => {
    renderCard({ agent: worktreeAgent, expandedAgentId: AGENT_ID });

    await openActions();
    fireEvent.click(action("copy"));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "/repo/.dispatch/worktrees/worker-1"
      )
    );
  });

  it("offers copy worktree path only for worktree agents", async () => {
    renderCard({ expandedAgentId: AGENT_ID });
    await openActions();
    expect(screen.queryByTestId("agent-action-copy")).toBeNull();
    expect(action("move")).toBeTruthy();
  });
});

describe("AgentCardActions and child agents", () => {
  it("routes pause to the stop dialog and archive to the delete dialog", async () => {
    const { props } = renderCard({ expandedAgentId: AGENT_ID });

    await openActions();
    fireEvent.click(action("pause"));
    expect(props.setStopTarget).toHaveBeenCalledWith(props.agent);
    expect(props.setStopConfirmOpen).toHaveBeenCalledWith(true);
    expect(props.setDeleteTarget).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId(`agent-archive-${AGENT_ID}`));
    expect(props.setDeleteTarget).toHaveBeenCalledWith(props.agent);
    expect(props.setDeleteConfirmOpen).toHaveBeenCalledWith(true);
    expect(props.setStopTarget).toHaveBeenCalledTimes(1);
  });

  it("offers Open in IDE only for a checkout on this machine", async () => {
    const { rerender } = renderCard({ expandedAgentId: AGENT_ID });
    await openActions();
    expect(
      screen
        .getByRole("menu")
        .querySelector('[data-testid^="agent-action-ide"]')
    ).not.toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    rerender({ agent: makeAgent({ ideOpen: false }) });
    await openActions();
    expect(
      screen
        .getByRole("menu")
        .querySelector('[data-testid^="agent-action-ide"]')
    ).toBeNull();
    expect(screen.queryByText(/Open in/)).toBeNull();
  });

  it("keeps the overflow menu last, and repeats archive inside it", async () => {
    const child = makeChild({ role: "standard", persona: undefined });
    const { props } = renderCard({
      agents: [makeAgent(), child],
      childAgents: [child],
      expandedAgentId: AGENT_ID,
    });
    const archive = screen.getByTestId(`agent-archive-${AGENT_ID}`);
    const more = screen.getByTestId(`agent-more-${AGENT_ID}`);
    expect(archive.parentElement?.lastElementChild).toBe(more);

    await openActions();
    expect(action("archive").textContent).toContain("+ 1 sub agent");
    fireEvent.click(action("archive"));
    expect(props.setDeleteTarget).toHaveBeenCalledWith(props.agent);
  });

  it("disables archiving mid-archive and offers a single resume when stopped", async () => {
    const { rerender } = renderCard({
      agent: makeAgent({ status: "archiving" }),
      expandedAgentId: AGENT_ID,
    });
    expect(screen.getByTestId(`agent-archive-${AGENT_ID}`)).toHaveProperty(
      "disabled",
      true
    );
    // Archiving reads as stopped, so only the explicit archiving checks keep the
    // resume affordances off the card while teardown runs.
    expect(screen.queryByRole("button", { name: "Resume session" })).toBeNull();
    await openActions();
    expect(screen.queryByTestId("agent-action-pause")).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    rerender({ agent: makeAgent({ status: "stopped" }) });
    expect(screen.getByTestId(`agent-archive-${AGENT_ID}`)).toHaveProperty(
      "disabled",
      false
    );
    // One play button: the header's.
    expect(screen.getAllByRole("button", { name: /^Resume/ })).toHaveLength(1);
    await openActions();
    expect(screen.queryByTestId("agent-action-pause")).toBeNull();
  });

  it("keeps only pinning on persona cards and credits the launching parent", async () => {
    const { rerender } = renderCard({
      agent: makeChild({ id: AGENT_ID, parentAgentId: "agt_launcher" }),
      agents: [makeAgent({ id: "agt_launcher", name: "worker-1" })],
      expandedAgentId: AGENT_ID,
    });

    expect(screen.queryByTestId(`agent-archive-${AGENT_ID}`)).toBeNull();
    expect(screen.queryByTestId(`agent-more-${AGENT_ID}`)).toBeNull();
    expect(screen.getByText("security-review")).toBeTruthy();

    // Parent resolved by id when it is in the list...
    expect(screen.getByText("from worker-1")).toBeTruthy();

    // ...and falls back to the id when the lookup has no name either.
    rerender({
      agent: makeChild({ id: AGENT_ID, parentAgentId: "agt_missing_xyz789" }),
    });
    await waitFor(
      () => expect(screen.getByText("from agt_missing_xyz789")).toBeTruthy(),
      { timeout: 3000 }
    );
  });

  it("summarises sub agents and grows the same rows in place when opened", () => {
    const children = [
      makeChild({ id: "agt_c1", persona: "security-review" }),
      makeChild({ id: "agt_c2", persona: "ux-review" }),
    ];
    const { props, rerender } = renderCard({
      childAgents: children,
      expandedAgentId: AGENT_ID,
      connectedAgentId: "agt_c2",
    });

    const toggle = screen.getByTestId("sub-agents-toggle");
    expect(toggle.textContent).toContain("2 sub agents");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // Nothing is running, so the summary has no row to show yet.
    expect(screen.queryByTestId("sub-agent-row-agt_c1")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("sub-agent-row-agt_c1")).toBeTruthy();
    expect(screen.getByText("ux-review")).toBeTruthy();
    // The sub agent whose stream is open is marked.
    expect(
      screen.getByTestId("sub-agent-row-agt_c2").getAttribute("aria-current")
    ).toBe("page");

    fireEvent.click(screen.getByTestId("sub-agent-row-agt_c1"));
    expect(props.openAgent).toHaveBeenCalledWith(children[0]);

    rerender({ childAgents: [] });
    expect(screen.queryByTestId("sub-agents-toggle")).toBeNull();
  });

  it("counts archived reviewers' reviews without listing them as sub agents", async () => {
    const entry = (
      name: string,
      toAgentId: string,
      archived: boolean,
      openFindings: number,
      findingCount: number
    ) => ({
      streamId: `agt_${name}`,
      threadId: `rv_${name}`,
      reviewId: `rv_${name}`,
      toAgentId,
      createdAt: "2026-07-15T12:00:00.000Z",
      archived,
      status: openFindings ? ("open" as const) : ("resolved" as const),
      openFindings,
      findingCount,
    });
    const summary = (archived: boolean) => ({
      agents: {
        agt_react: entry("react", AGENT_ID, archived, 2, 2),
        agt_clean: entry("clean", AGENT_ID, archived, 0, 0),
        // Another parent's reviewer never counts on this card.
        agt_elsewhere: entry("elsewhere", "agt_other", true, 1, 1),
      },
    });
    let reviews = summary(false);
    apiMock.mockImplementation(async (url: string) => {
      if (url === "/api/v1/chat/reviews") return reviews;
      if (url.startsWith("/api/v1/personas")) return { personas: [] };
      return {};
    });
    const live = [
      makeChild({
        id: "agt_react",
        name: "react",
        persona: "frontend-react-review",
      }),
      makeChild({ id: "agt_clean", name: "clean", persona: "code-review" }),
    ];
    renderCard({ childAgents: live, expandedAgentId: AGENT_ID });
    fireEvent.click(screen.getByTestId("sub-agents-toggle"));
    await waitFor(() =>
      expect(
        screen.getAllByRole("img", { name: "2 open findings" })
      ).toHaveLength(2)
    );
    expect(screen.getByTestId("sub-agent-agt_react")).toBeTruthy();
    cleanup();

    // Archive both reviewers, then leave and reopen the parent: no rows for
    // them, but their outcomes still count once each.
    reviews = summary(true);
    renderCard({ childAgents: [], expandedAgentId: AGENT_ID });
    await screen.findByRole("img", { name: "1 resolved" });
    expect(screen.getByRole("img", { name: "2 open findings" })).toBeTruthy();
    expect(screen.queryByTestId("sub-agents-toggle")).toBeNull();
    expect(screen.queryByTestId("sub-agent-agt_react")).toBeNull();
    expect(screen.queryByText(/archived/)).toBeNull();
    // With no row to reach them, the totals line opens the open findings.
    expect(
      screen.getByRole("button", {
        name: "Reviews: 2 open findings, 1 resolved. Open the newest archived review with open findings",
      })
    ).toBeTruthy();
    cleanup();

    // Once those findings are resolved, the totals are only a count.
    reviews = {
      agents: {
        agt_react: entry("react", AGENT_ID, true, 0, 2),
        agt_clean: entry("clean", AGENT_ID, true, 0, 0),
        agt_elsewhere: entry("elsewhere", "agt_other", true, 1, 1),
      },
    };
    renderCard({ childAgents: [], expandedAgentId: AGENT_ID });
    await screen.findByRole("img", { name: "2 resolved" });
    expect(screen.queryByTestId("sub-agent-reviews-open")).toBeNull();
  });

  it("gives each sub agent its own menu, last in its row", async () => {
    const running = makeChild({
      id: "agt_run",
      role: "standard",
      persona: undefined,
      name: "builder-one",
    });
    const stopped = makeChild({
      id: "agt_stop",
      role: "standard",
      persona: undefined,
      name: "builder-two",
      status: "stopped",
    });
    const { props } = renderCard({
      agents: [makeAgent(), running, stopped],
      childAgents: [running, stopped],
      expandedAgentId: AGENT_ID,
    });
    fireEvent.click(screen.getByTestId("sub-agents-toggle"));

    const row = screen.getByTestId("sub-agent-agt_run");
    const menu = screen.getByTestId("sub-agent-menu-agt_run");
    expect(menu.parentElement?.lastElementChild).toBe(menu);
    expect(row.contains(menu)).toBe(true);
    // The menu is a sibling of the row's open target, not inside it.
    expect(screen.getByTestId("sub-agent-row-agt_run").contains(menu)).toBe(
      false
    );

    const openMenu = async (id: string) => {
      fireEvent.keyDown(screen.getByTestId(`sub-agent-menu-${id}`), {
        key: "ArrowDown",
      });
      await screen.findByRole("menu");
    };

    await openMenu("agt_run");
    fireEvent.click(screen.getByTestId("sub-agent-action-pause-agt_run"));
    expect(props.setStopTarget).toHaveBeenCalledWith(running);
    expect(props.setStopConfirmOpen).toHaveBeenCalledWith(true);
    expect(props.openAgent).not.toHaveBeenCalled();

    await openMenu("agt_run");
    fireEvent.click(screen.getByTestId("sub-agent-action-archive-agt_run"));
    expect(props.setDeleteTarget).toHaveBeenCalledWith(running);

    await openMenu("agt_run");
    fireEvent.click(screen.getByTestId("sub-agent-action-details-agt_run"));
    expect(
      await screen.findByRole("heading", { name: "Session details" })
    ).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });

    // A stopped sub agent resumes from its row or its menu.
    fireEvent.click(screen.getByTestId("sub-agent-resume-agt_stop"));
    expect(props.startAgent).toHaveBeenCalledWith(stopped);
    await openMenu("agt_stop");
    expect(screen.queryByTestId("sub-agent-action-pause-agt_stop")).toBeNull();
    fireEvent.click(screen.getByTestId("sub-agent-action-resume-agt_stop"));
    expect(props.startAgent).toHaveBeenCalledTimes(2);
  });

  it("disables Start a review with a reason when personas can't load", async () => {
    renderCard({ expandedAgentId: AGENT_ID });
    await openActions();
    // The mocked personas request returns none, i.e. it failed to load.
    await waitFor(() =>
      expect(action("review").getAttribute("data-disabled")).not.toBeNull()
    );
    expect(action("review").textContent).toContain("Unavailable");
  });

  it("keeps a sub agent's Change workspace dialog open when its row unmounts", async () => {
    const child = makeChild({
      id: "agt_ws",
      role: "standard",
      persona: undefined,
      name: "builder-ws",
    });
    renderCard({
      agents: [makeAgent(), child],
      childAgents: [child],
      expandedAgentId: AGENT_ID,
    });
    fireEvent.click(screen.getByTestId("sub-agents-toggle"));
    fireEvent.keyDown(screen.getByTestId("sub-agent-menu-agt_ws"), {
      key: "ArrowDown",
    });
    await screen.findByRole("menu");
    fireEvent.click(screen.getByTestId("sub-agent-action-move-agt_ws"));
    expect(
      await screen.findByRole("heading", { name: "Change workspace" })
    ).toBeTruthy();

    // Collapsing the list unmounts the row that opened the dialog.
    fireEvent.click(screen.getByTestId("sub-agents-toggle"));
    expect(screen.queryByTestId("sub-agent-agt_ws")).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Change workspace" })
    ).toBeTruthy();
  });

  it("surfaces the last error inside the expanded card", () => {
    renderCard({
      agent: makeAgent({
        status: "error",
        lastError: "worktree checkout failed",
      }),
      expandedAgentId: AGENT_ID,
    });

    const alert = within(screen.getByRole("alert"));
    expect(alert.getByText("Last error")).toBeTruthy();
    expect(
      alert.getByRole("region", { name: "Error message" }).textContent
    ).toBe("worktree checkout failed");
    expect(card().className).not.toContain("opacity-60");
  });
});
