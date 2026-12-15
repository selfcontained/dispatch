import { localAgentPlacement } from "@/test-utils/__fixtures__/agent-placement";
// @vitest-environment jsdom
vi.mock(
  "@/components/app/chat/composer-input",
  () => import("@/test-utils/composer-input")
);
import type { ChatTurnEntry, StreamEntry } from "@dispatch/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { getDefaultStore } from "jotai";
import { chatShowProgressTextAtom } from "@/lib/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Agent } from "@/components/app/types";
import {
  block,
  blockEntry,
  FILE_BODY,
  launchBlock,
  questionBody,
  reviewBlock,
  turnEntry as turnRow,
} from "@/test-utils/blocks";
import { api } from "@/lib/api";

import {
  ChatPane,
  clearChatScrollMemory,
  entryOwner,
  filterStreamView,
  isMainColumnEntry,
  landedTurn,
  visibleStreamEntries,
  type StreamView,
  readChatScrollPosition,
  REMEMBER_THROTTLE_MS,
  rememberChatScrollPosition,
} from "./chat-pane";

// The pane's data layer is exercised elsewhere; here it is replaced so the
// pane's own decisions can be driven directly: what the composer does with a
// typed message, and what shows when the feed has no chat messages.
const H = vi.hoisted(() => ({
  entries: [] as unknown[],
  unreadCount: 0,
  isLoading: false,
  error: null as Error | null,
  refetch: vi.fn(),
  send: vi.fn(async (_input: unknown) => ({}) as never),
  answer: vi.fn(async (_input: unknown) => ({}) as never),
  // Stable like the real `mutate`: the pane hangs memoised callbacks off it.
  answerNow: vi.fn(),
  sendNow: vi.fn(),
  markRead: vi.fn(),
  /** What the thread panel shows for whichever thread is open. */
  threadRoot: null as unknown,
  /** The agents list the peers query resolves to. */
  agents: [] as unknown[],
  /** The lineage the pane reads: the page agent's root, and what sits under it. */
  rootId: null as string | null,
  descendants: new Set<string>() as ReadonlySet<string>,
  /** Every root id the feed was asked for, in order. */
  streamIds: [] as Array<string | null>,
}));

// No real request may be in flight under a test: the pane's peers query
// (`GET /api/v1/agents`) would otherwise hit whatever answers the jsdom
// origin, and a resolved directory re-renders every post.
vi.mock("@/lib/api", () => ({
  api: vi.fn(async (url: string) =>
    url === "/api/v1/projects" ? [] : { agents: H.agents }
  ),
}));

const emptyHistoricalSeats = {};
vi.mock("@/hooks/use-agent-tree", () => ({
  useAgentSeats: () => emptyHistoricalSeats,
  useAgentScopeProjectId: () => undefined,
  useDeliveryAgents: () => H.agents,
  useRootAgentId: (agentId: string | null) => H.rootId ?? agentId,
  useDescendantAgentIds: () => H.descendants,
  useAgentRecord: (agentId: string | null) =>
    (H.agents as Agent[]).find((a) => a.id === agentId) ?? null,
}));

vi.mock("@/hooks/use-stream", () => ({
  useStreamFeed: (rootId: string | null) => ({
    entries: (H.streamIds.push(rootId), H.entries),
    unreadCount: H.unreadCount,
    hasOlder: false,
    isLoading: H.isLoading,
    isFetchingOlder: false,
    error: H.error,
    loadOlder: vi.fn(),
    refetch: H.refetch,
  }),
  usePostBlock: () => ({
    mutate: H.sendNow,
    mutateAsync: H.send,
    isPending: false,
    variables: undefined,
  }),
  useMarkThreadRead: () => ({ mutate: vi.fn(), isPending: false }),
  useAnswerQuestion: () => ({
    mutate: H.answerNow,
    mutateAsync: H.answer,
    isPending: false,
    variables: undefined,
  }),
  useSubmitForm: (() => {
    const mutate = vi.fn();
    const mutateAsync = vi.fn();
    return () => ({
      mutate,
      mutateAsync,
      isPending: false,
      variables: undefined,
    });
  })(),
  useRetryDelivery: (() => {
    const mutate = vi.fn();
    return () => ({ mutate, isPending: false, variables: undefined });
  })(),
  useRetryTurn: (() => {
    const mutate = vi.fn();
    return () => ({ mutate, isPending: false, variables: undefined });
  })(),
  useResendAfterSignIn: (() => {
    const mutate = vi.fn();
    return () => ({ mutate, isPending: false, variables: undefined });
  })(),
  useSetBlockState: (() => {
    const mutate = vi.fn();
    return () => ({ mutate, isPending: false, variables: undefined });
  })(),
  useMarkStreamRead: () => H.markRead,
  useThread: () => ({
    root: H.threadRoot,
    replies: [],
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  }),
  // One mutate for the whole file: the feed's rows are memoised on a context
  // built from it.
  useToggleReaction: (() => {
    const mutate = vi.fn();
    return () => ({ mutate });
  })(),
}));
// Counts renders of a post's markdown body: the feed's rows are memoised,
// so a pane re-render that changes nothing they show must not reach it.
const markdownRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/components/ui/markdown", () => ({
  Markdown: ({ children }: { children: string }) => {
    markdownRenders.count += 1;
    return <div data-testid="markdown-mock">{children}</div>;
  },
}));
vi.mock("@/components/ui/markdown-mermaid", () => ({
  MermaidBlock: () => null,
}));
vi.mock("@/components/ui/markdown-mermaid-theme", () => ({
  useMermaidTheme: () => "default",
}));

const agent: Agent = {
  id: "agt_1",
  name: "demo",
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

function Wrapper({ children }: { children: ReactNode }) {
  // One client per mounted tree: a rerender must not hand the pane a fresh
  // client (and so fresh query/mutation state) that the app never would.
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false } },
      })
  );
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
}

function renderPane(props: Partial<Parameters<typeof ChatPane>[0]> = {}) {
  return render(
    <ChatPane
      agentId="agt_1"
      agent={agent}
      active={true}
      openLightbox={vi.fn()}
      isMobile={false}
      {...props}
    />,
    { wrapper: Wrapper }
  );
}

/**
 * A turn run by `agentId`, settled, with a couple of steps: its answer
 * block ("answer <id>") with the turn attached. The prompt ("prompt <id>")
 * is the turn's own record; the user's block is a row of its own.
 */
function turnEntry(
  id: string,
  agentId: string,
  at: string,
  overrides: Partial<ChatTurnEntry> = {}
): StreamEntry {
  return turnRow({
    id,
    author: { kind: "agent", agentId },
    text: `answer ${id}`,
    createdAt: at,
    turn: {
      prompt: { source: "chat", text: `prompt ${id}`, attachments: [] },
      trace: {
        startedAt: at,
        endedAt: at,
        finalResult: "ok",
        steps: [
          {
            id: `${id}:s1`,
            kind: "execute",
            label: "pnpm test",
            status: "ok",
            startedAt: at,
            endedAt: at,
            detail: { input: { command: "pnpm test" } },
          },
          {
            id: `${id}:s2`,
            kind: "read",
            label: "read a.ts",
            status: "ok",
            startedAt: at,
            endedAt: at,
            detail: { locations: [{ path: "a.ts" }] },
          },
        ],
      },
      ...overrides,
    },
  });
}

/** A block from `from` (an agent) addressed to `to`. */
function agentPost(
  id: string,
  from: string,
  to: string | null,
  text: string,
  at = "2026-09-02T10:00:00.000Z"
): StreamEntry {
  return blockEntry(
    block({
      id,
      author: { kind: "agent", agentId: from },
      toAgentId: to,
      text,
      delivered: true,
      createdAt: at,
    })
  );
}

/**
 * The feed holds the place it opened at against layout moving it, until the
 * reader's first input. Tests that move the scroller themselves right after
 * opening start once that hold is over.
 */
function endOpeningHold(scroll: HTMLElement) {
  fireEvent.wheel(scroll);
}

function typeAndSend(text: string) {
  const input = screen.getByTestId("chat-composer-input");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter" });
}

beforeEach(() => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
  );
  markdownRenders.count = 0;
  H.entries = [];
  H.unreadCount = 0;
  H.isLoading = false;
  H.error = null;
  H.refetch.mockReset();
  H.send.mockReset();
  H.answer.mockReset();
  H.markRead.mockReset();
  H.threadRoot = null;
  H.agents = [];
  H.rootId = null;
  H.descendants = new Set();
  H.streamIds = [];
  Element.prototype.scrollTo = vi.fn();
  clearChatScrollMemory();
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  getDefaultStore().set(chatShowProgressTextAtom, false);
});

describe("entryOwner / filterStreamView", () => {
  const T = "2026-09-02T10:00:00.000Z";
  const rootView: StreamView = {
    agentId: "agt_1",
    rootId: "agt_1",
    descendants: new Set(["agt_child", "agt_grandchild"]),
  };
  const childView: StreamView = {
    agentId: "agt_child",
    rootId: "agt_1",
    descendants: new Set(["agt_grandchild"]),
  };
  const entries: StreamEntry[] = [
    turnEntry("root-turn", "agt_1", T),
    turnEntry("child-turn", "agt_child", T),
    turnEntry("grandchild-turn", "agt_grandchild", T),
    turnEntry("sibling-turn", "agt_sibling", T),
    blockEntry(block({ id: "human-chat", authorKind: "user" })),
    agentPost("root-reply", "agt_1", null, "for people"),
    agentPost("child-reply", "agt_child", null, "child for people"),
    agentPost("from-child", "agt_child", "agt_1", "to root"),
    agentPost("to-child", "agt_1", "agt_child", "to child"),
    agentPost("to-grandchild", "agt_child", "agt_grandchild", "launch"),
    blockEntry(launchBlock({ id: "child-launch", toAgentId: "agt_child" })),
    blockEntry(
      launchBlock({
        id: "grandchild-launch",
        toAgentId: "agt_grandchild",
        launchedByAgentId: "agt_child",
      })
    ),
  ];
  const _ids = (list: StreamEntry[]) => list.map((entry) => entry.id);

  it("retains root and archived launches without live descendants", () => {
    const launches = ["agt_1", "archived-child"].map((toAgentId) =>
      blockEntry(launchBlock({ id: toAgentId, streamId: "agt_1", toAgentId }))
    );
    expect(
      filterStreamView(launches, { ...rootView, descendants: new Set() }, false)
    ).toEqual(launches);
  });

  it.each([false, true])(
    "retains standalone reviews and deduplicates loaded launches (children=%s)",
    (show) => {
      const review = reviewBlock({
        id: "review",
        threadId: "launch",
        replyTo: "launch",
        author: { kind: "agent", agentId: "agt_child" },
        toAgentId: "agt_1",
      });
      const row = blockEntry(review);
      const launch = blockEntry(
        launchBlock({
          id: "launch",
          streamId: "agt_1",
          toAgentId: "agt_child",
          blocks: [review],
        })
      );
      for (const view of [rootView, childView]) {
        expect(visibleStreamEntries([row], view, show)).toEqual([row]);
        expect(visibleStreamEntries([launch, row], view, show)).toEqual([
          launch,
        ]);
      }
    }
  );

  it("exposes unresolved failed parent requests but hides them once recovered", () => {
    const failed = blockEntry(
      block({
        id: "failed",
        author: { kind: "agent", agentId: "agt_child" },
        toAgentId: "agt_1",
        threadId: "launch",
        delivered: false,
        body: {
          kind: "question",
          data: { options: [{ label: "Yes" }], parentHandled: true },
          state: {},
        },
      })
    );
    expect(visibleStreamEntries([failed], rootView, false)).toEqual([failed]);
    failed.block.delivered = true;
    expect(visibleStreamEntries([failed], rootView, false)).toEqual([failed]);
  });

  it.each(["question", "form"] as const)(
    "keeps a settled %s visible until its answer reaches the child",
    (kind) => {
      const actor = {
        by: { kind: "agent" as const, agentId: "agt_1" },
        at: T,
        blockId: "reply",
      };
      const reply = block({
        id: "reply",
        toAgentId: "agt_child",
        delivered: false,
      });
      const ask = blockEntry(
        block({
          id: "ask",
          author: { kind: "agent", agentId: "agt_child" },
          toAgentId: "agt_1",
          threadId: "launch",
          delivered: true,
          inputReply: reply,
          body:
            kind === "question"
              ? {
                  kind,
                  data: { options: [{ label: "Yes" }], parentHandled: true },
                  state: { answer: { ...actor, value: "Yes" } },
                }
              : {
                  kind,
                  data: { fields: [], parentHandled: true },
                  state: { submission: { ...actor, values: {} } },
                },
        })
      );
      expect(visibleStreamEntries([ask], rootView, false)).toEqual([ask]);
      reply.delivered = true;
      expect(visibleStreamEntries([ask], rootView, false)).toEqual([ask]);
    }
  );

  it("never suppresses stored posts by parent, child or peer authors", () => {
    const posts = ["agt_1", "agt_child", "agt_peer"].map((id) =>
      agentPost(id, id, "agt_1", id)
    );
    for (const view of [rootView, childView]) {
      expect(filterStreamView(posts, view, false)).toEqual(posts);
      expect(filterStreamView(posts, view, true)).toEqual(posts);
    }
  });

  it("keeps the user's explicit messages to another root visible", () => {
    const message = blockEntry(
      block({ id: "external", authorKind: "user", toAgentId: "another-root" })
    );
    expect(filterStreamView([message], rootView, false)).toEqual([message]);
  });

  it("keeps a launch card with the agent it launched or a parent of it", () => {
    const cardFor = (to: string) =>
      blockEntry(launchBlock({ id: `card-${to}`, toAgentId: to }));
    // The page's own card.
    expect(entryOwner(cardFor("agt_child"), childView)).toBe("own");
    // A descendant's card, on an ancestor's page.
    expect(entryOwner(cardFor("agt_grandchild"), rootView)).toBe("own");
    expect(entryOwner(cardFor("agt_grandchild"), childView)).toBe("own");
    // A sibling's card is not the child's.
    expect(entryOwner(cardFor("agt_sibling"), childView)).toBe("other");
  });

  it("names whose a row is", () => {
    expect(entryOwner(entries[0]!, rootView)).toBe("own");
    expect(entryOwner(entries[1]!, rootView)).toBe("child");
    // A turn is its agent's block like any other: one by an agent outside
    // the tree, for people, is the stream's and so the root's, and no
    // child's.
    expect(entryOwner(entries[3]!, rootView)).toBe("own");
    expect(entryOwner(entries[3]!, childView)).toBe("other");
  });
});

describe("ChatPane", () => {
  it("reads and posts to the selected agent home", async () => {
    H.rootId = "agt_root";
    H.entries = [blockEntry(block({ id: "human-chat", text: "hi" }))];
    renderPane({ agentId: "agt_child", agent: { ...agent, id: "agt_child" } });
    expect(H.streamIds).toContain("agt_child");
    expect(H.streamIds).not.toContain("agt_root");

    typeAndSend("do this");
    await waitFor(() => expect(H.send).toHaveBeenCalled());
    expect(H.send.mock.calls[0]![0]).toMatchObject({
      text: "do this",
    });
  });

  it("disables MCP inventory for an offline selected agent", () => {
    renderPane({ agent: { ...agent, status: "stopped" } });
    expect(screen.queryByRole("button", { name: "MCP servers" })).toBeNull();
    typeAndSend("/mcp");
    expect(screen.queryByRole("dialog", { name: "MCP servers" })).toBeNull();
    expect(
      vi.mocked(api).mock.calls.some(([url]) => url.endsWith("/mcp-inventory"))
    ).toBe(false);
  });

  it("opens MCP inventory locally via slash command for the selected child", async () => {
    vi.mocked(api).mockClear();
    H.rootId = "agt_root";
    H.entries = [blockEntry(block({ id: "human-chat", text: "hi" }))];
    const previous = vi.mocked(api).getMockImplementation();
    vi.mocked(api).mockImplementation(async (url) =>
      url.endsWith("/mcp-inventory")
        ? ({
            agentId: "agt_child",
            status: "ok",
            inventory: { version: 1, servers: [] },
          } as never)
        : ((url === "/api/v1/projects" ? [] : { agents: H.agents }) as never)
    );
    try {
      renderPane({
        agentId: "agt_child",
        agent: { ...agent, id: "agt_child" },
      });
      expect(screen.queryByRole("button", { name: "MCP servers" })).toBeNull();
      typeAndSend("/mcp");
      await screen.findByText("No MCP servers reported.");
      const requests = vi
        .mocked(api)
        .mock.calls.filter(([url]) => url.endsWith("/mcp-inventory"));
      expect(requests).toHaveLength(1);
      expect(requests[0]![0]).toBe("/api/v1/agents/agt_child/mcp-inventory");
      expect(H.send).not.toHaveBeenCalled();
    } finally {
      if (previous) vi.mocked(api).mockImplementation(previous);
    }
  });

  it("lists one Dispatch /usage, hides engine /usage, and opens the usage popover on pick", async () => {
    vi.mocked(api).mockClear();
    const previous = vi.mocked(api).getMockImplementation();
    vi.mocked(api).mockImplementation(async (url) =>
      url.endsWith("/commands")
        ? ({
            commands: [
              { name: "usage", description: "Engine usage" },
              { name: "mcp", description: "Engine mcp" },
              { name: "skills", description: "List skills" },
            ],
          } as never)
        : ((url === "/api/v1/projects" ? [] : { agents: H.agents }) as never)
    );
    try {
      renderPane();
      const input = screen.getByTestId(
        "chat-composer-input"
      ) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "/", selectionStart: 1 } });
      await waitFor(() => {
        const allText = screen
          .getAllByTestId("slash-option")
          .map((option) => option.textContent ?? "");
        expect(allText.some((text) => text.includes("/skills"))).toBe(true);
      });
      const allText = screen
        .getAllByTestId("slash-option")
        .map((option) => option.textContent ?? "");
      expect(allText.filter((text) => text.includes("/usage"))).toHaveLength(1);
      expect(allText.some((text) => text.includes("Engine usage"))).toBe(false);

      input.focus();
      fireEvent.change(input, { target: { value: "/us", selectionStart: 3 } });
      const usageOptions = screen.getAllByTestId("slash-option");
      expect(usageOptions).toHaveLength(1);
      expect(usageOptions[0]!.textContent).toContain("/usage");
      expect(usageOptions[0]!.textContent).toContain("Dispatch");

      fireEvent.keyDown(input, { key: "Enter" });
      const panel = await screen.findByTestId("composer-plans-panel");
      expect(H.send).not.toHaveBeenCalled();
      expect(input.value).toBe("");

      fireEvent.keyDown(panel, { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByTestId("composer-plans-panel")).toBeNull()
      );
      expect(document.activeElement).toBe(input);
    } finally {
      if (previous) vi.mocked(api).mockImplementation(previous);
    }
  });

  it("keeps the usage popover open on direct /usage submit and restores composer focus on Escape", async () => {
    renderPane();
    const input = screen.getByTestId(
      "chat-composer-input"
    ) as HTMLTextAreaElement;
    expect(screen.queryByTestId("composer-plans-panel")).toBeNull();

    // Direct submit via Enter (menu dismissed)
    input.focus();
    fireEvent.change(input, { target: { value: "/usage", selectionStart: 6 } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.keyDown(input, { key: "Enter" });
    let panel = await screen.findByTestId("composer-plans-panel");
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("composer-plans-panel")).toBe(panel);
    expect(H.send).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("composer-plans-panel")).toBeNull()
    );
    expect(document.activeElement).toBe(input);

    // Direct submit via Send button
    fireEvent.change(input, { target: { value: "/usage", selectionStart: 6 } });
    fireEvent.keyDown(input, { key: "Escape" });
    const send = screen.getByTestId("chat-composer-send");
    send.focus();
    fireEvent.click(send);
    panel = await screen.findByTestId("composer-plans-panel");
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("composer-plans-panel")).toBe(panel);
    expect(H.send).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("composer-plans-panel")).toBeNull()
    );
    expect(document.activeElement).toBe(input);

    // Clicking an outside input while open does not pull focus back to composer
    const outsideInput = document.createElement("input");
    document.body.appendChild(outsideInput);
    try {
      input.focus();
      fireEvent.change(input, {
        target: { value: "/usage", selectionStart: 6 },
      });
      fireEvent.keyDown(input, { key: "Enter" });
      await screen.findByTestId("composer-plans-panel");
      // Wait a tick for Radix's outside pointerdown listener to attach.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      fireEvent.pointerDown(outsideInput);
      outsideInput.focus();
      await waitFor(() =>
        expect(screen.queryByTestId("composer-plans-panel")).toBeNull()
      );
      expect(document.activeElement).toBe(outsideInput);
    } finally {
      outsideInput.remove();
    }

    // Clicking the Usage chip directly keeps focus return on the trigger
    const chip = screen.getByTestId("composer-plans-chip");
    chip.focus();
    fireEvent.click(chip);
    panel = await screen.findByTestId("composer-plans-panel");
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("composer-plans-panel")).toBeNull()
    );
    expect(document.activeElement).toBe(chip);
  });

  it("sends /usage with trailing text as a normal message", async () => {
    renderPane();
    typeAndSend("/usage details");
    await waitFor(() => expect(H.send).toHaveBeenCalled());
    expect(H.send).toHaveBeenCalledWith({
      text: "/usage details",
      attachments: [],
    });
    expect(screen.queryByTestId("composer-plans-panel")).toBeNull();
  });

  it("posts to the root with no recipient from the root's own page", async () => {
    H.entries = [blockEntry(block({ id: "human-chat", text: "hi" }))];
    renderPane();
    typeAndSend("do this");
    await waitFor(() => expect(H.send).toHaveBeenCalled());
    expect(H.send.mock.calls[0]![0]).not.toHaveProperty("to");
  });

  it("shows every stored post in the selected child home", () => {
    H.rootId = "agt_1";
    H.entries = [
      turnEntry("root-turn", "agt_1", "2026-09-02T10:00:00.000Z"),
      turnEntry("child-turn", "agt_child", "2026-09-02T10:01:00.000Z"),
      agentPost("to-child", "agt_1", "agt_child", "please review"),
      agentPost("root-reply", "agt_1", null, "for people"),
    ];
    renderPane({
      agentId: "agt_child",
      agent: { ...agent, id: "agt_child", name: "reviewer" },
    });
    expect(screen.queryByText("answer root-turn")).toBeTruthy();
    expect(screen.queryByText("for people")).toBeTruthy();
    expect(screen.getByText("answer child-turn")).toBeTruthy();
    expect(screen.getByText("please review")).toBeTruthy();
  });

  it("shows a child's turn as a post under the child's name, like the parent's", async () => {
    H.agents = [
      { ...agent, id: "agt_1", name: "demo" },
      { ...agent, id: "agt_child", name: "reviewer", parentAgentId: "agt_1" },
    ];
    H.descendants = new Set(["agt_child"]);
    H.entries = [
      turnEntry("root-turn", "agt_1", "2026-09-02T10:00:00.000Z"),
      turnEntry("child-turn", "agt_child", "2026-09-02T10:01:00.000Z"),
    ];
    renderPane();
    // Both answers are in full; the child's under its own name.
    expect(screen.getByText("answer root-turn")).toBeTruthy();
    expect(screen.getByText("answer child-turn")).toBeTruthy();
    const posts = screen.getAllByTestId("chat-message");
    const childPost = posts.find(
      (post) => post.getAttribute("data-block-id") === "child-turn"
    )!;
    expect(childPost.getAttribute("data-author")).toBe("peer");
    expect(childPost.getAttribute("data-origin")).toBe("turn");
    await waitFor(() =>
      expect(
        childPost.querySelector('[data-testid="chat-post-author"]')?.textContent
      ).toBe("reviewer")
    );
    // Its steps fold under the answer, as the parent's do.
    expect(childPost.querySelector('[data-testid="chat-turn"]')).not.toBeNull();
  });

  it("keeps intentional child posts visible with the old disabled preference", () => {
    localStorage.setItem("dispatch:chatShowChildAgents", "false");
    H.entries = [agentPost("from-child", "agt_child", "agt_1", "child update")];
    renderPane();
    expect(screen.getByText("child update")).toBeTruthy();
  });

  it("offers the jump-to-bottom button, marked, for a live row that lands mid-feed", () => {
    const first = blockEntry(
      block({
        id: "a1",
        text: "first",
        createdAt: "2026-09-02T10:00:00.000Z",
      })
    );
    const last = blockEntry(
      block({ id: "a2", text: "last", createdAt: "2026-09-02T10:05:00.000Z" })
    );
    H.entries = [first, last];
    const { rerender } = renderPane();
    const scroll = screen.getByTestId("chat-scroll");
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, value: 100, writable: true },
    });

    fireEvent.scroll(scroll);
    // Scrolled up, the way back is offered; nothing new is marked on it.
    expect(
      screen.queryByTestId("chat-jump-to-bottom")?.getAttribute("data-pending")
    ).toBeFalsy();

    H.entries = [
      first,
      agentPost(
        "from-child",
        "agt_child",
        "agt_1",
        "landed late",
        "2026-09-02T10:03:00.000Z"
      ),
      last,
    ];
    rerender(
      <ChatPane
        agentId="agt_1"
        agent={agent}
        active={true}
        openLightbox={vi.fn()}
        isMobile={false}
      />
    );
    expect(
      screen.getByTestId("chat-jump-to-bottom").getAttribute("data-pending")
    ).toBe("true");
  });

  it("does not re-render memoised posts when the pane re-renders with equal data", async () => {
    H.entries = [blockEntry(block({ id: "a", text: "**bold** body" }))];
    const stable = {
      openLightbox: vi.fn(),
    };
    const { rerender } = renderPane(stable);
    // Let mount-time queries (peers, injection hold) settle, then take the
    // baseline so the assertion measures only what the rerender does. The
    // query cache notifies on a macrotask, so a microtask flush is not enough.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    const settled = markdownRenders.count;
    // Every agent.upsert hands the pane a fresh agent object with the same
    // content; the row context must stay referentially stable through it.
    rerender(
      <ChatPane
        agentId="agt_1"
        agent={{ ...agent }}
        active={true}
        isMobile={false}
        {...stable}
      />
    );
    expect(markdownRenders.count).toBe(settled);
  });

  it("shows no empty prompt while an agent's feed has no blocks", () => {
    H.entries = [];
    renderPane();
    expect(screen.queryByTestId("chat-empty")).toBeNull();
    expect(screen.queryByTestId("chat-message")).toBeNull();
  });

  it("shows no empty prompt under a launch card with no briefing", () => {
    H.entries = [
      blockEntry(
        launchBlock({
          id: "l1",
          toAgentId: "agt_1",
          launchState: {
            startup: {
              steps: [
                {
                  phase: "worktree",
                  label: "Creating git worktree",
                  startedAt: "2026-09-02T10:00:00.000Z",
                  status: "running",
                },
              ],
            },
          },
        })
      ),
    ];
    renderPane();
    expect(screen.queryByTestId("chat-empty")).toBeNull();
  });

  it("counts a launch card with a briefing as the start of the conversation", () => {
    H.entries = [
      blockEntry(
        launchBlock({ id: "l1", toAgentId: "agt_1", text: "Build the widget" })
      ),
    ];
    renderPane();
    expect(screen.queryByTestId("chat-empty")).toBeNull();
  });

  it("hides the empty state once a chat message exists", () => {
    H.entries = [blockEntry(block({ id: "a1", text: "hello" }))];
    renderPane();
    expect(screen.queryByTestId("chat-empty")).toBeNull();
  });

  it("draws the prompt as the user's own row above the turn's answer", () => {
    H.entries = [
      blockEntry(
        block({
          id: "u1",
          authorKind: "user",
          text: "run the tests",
          delivered: true,
          createdAt: "2026-09-02T10:00:00.000Z",
        })
      ),
      turnEntry("t1", "agt_1", "2026-09-02T10:00:05.000Z"),
    ];
    renderPane();
    const posts = screen.getAllByTestId("chat-message");
    expect(
      posts.map((post) => [
        post.getAttribute("data-author"),
        post.getAttribute("data-origin"),
      ])
    ).toEqual([
      ["user", null],
      ["agent", "turn"],
    ]);
    expect(posts[0]!.textContent).toContain("run the tests");
    expect(posts[1]!.textContent).toContain("answer t1");
    expect(posts[1]!.textContent).not.toContain("prompt t1");
    expect(screen.getByTestId("chat-turn").getAttribute("data-turn-id")).toBe(
      "t1"
    );
  });

  it("sends a plain message when no free-text question is open", () => {
    H.entries = [blockEntry(block({ id: "a1" }))];
    renderPane();
    expect(screen.queryByTestId("chat-reply-context")).toBeNull();
    typeAndSend("hello there");
    expect(H.send).toHaveBeenCalledWith({
      text: "hello there",
      attachments: [],
    });
    expect(H.answer).not.toHaveBeenCalled();
  });

  it("treats any block, even a bare file post, as a conversation", () => {
    H.entries = [
      blockEntry(
        block({
          id: "file:1",
          text: "",
          body: FILE_BODY,
          attachments: [
            {
              type: "file",
              fileId: 1,
              fileName: "shot.png",
              sizeBytes: 10,
              media: "image",
            },
          ],
          createdAt: "2026-09-02T10:00:01.000Z",
        })
      ),
    ];
    renderPane();
    expect(screen.queryByTestId("chat-empty")).toBeNull();
    expect(screen.getByTestId("chat-attachment-image")).toBeTruthy();
  });

  it("offers a retry and blocks sending while the feed failed to load", () => {
    H.error = new Error("boom");
    renderPane();
    expect(screen.getByTestId("chat-feed-error").textContent).toContain("boom");
    fireEvent.click(screen.getByTestId("chat-feed-retry"));
    expect(H.refetch).toHaveBeenCalledTimes(1);
    expect(
      (screen.getByTestId("chat-composer-input") as HTMLTextAreaElement)
        .disabled
    ).toBe(true);
    expect(
      (screen.getByTestId("chat-composer-input") as HTMLTextAreaElement)
        .placeholder
    ).toContain("retry above");
    expect(screen.queryByTestId("chat-empty")).toBeNull();
  });

  it("blocks sending while the feed is still loading", () => {
    H.isLoading = true;
    renderPane();
    expect(
      (screen.getByTestId("chat-composer-input") as HTMLTextAreaElement)
        .disabled
    ).toBe(true);
    expect(screen.queryByTestId("chat-empty")).toBeNull();
  });

  it("does not let an open question capture an unrelated main-stream message", () => {
    H.entries = [
      blockEntry(
        block({
          id: "q1",
          text: "Which branch?",
          body: questionBody([{ label: "main" }], { allowFreeform: true }),
        })
      ),
    ];
    renderPane();
    typeAndSend("@reviewer check this");
    expect(H.send).toHaveBeenCalledWith({
      text: "@reviewer check this",
      attachments: [],
    });
    expect(H.answer).not.toHaveBeenCalled();
  });

  it("answers a child's mirrored question inline without changing the composer recipient", () => {
    H.rootId = "agt_1";
    H.agents = [
      agent,
      { ...agent, id: "agt_child", name: "child", parentAgentId: "agt_1" },
    ];
    H.entries = [
      blockEntry(
        block({
          id: "child-ask",
          author: { kind: "agent", agentId: "agt_child" },
          threadId: "child-home",
          text: "Which channel?",
          body: questionBody([{ label: "Stable" }], { allowFreeform: true }),
        })
      ),
    ];
    renderPane();
    expect(screen.queryByTestId("chat-pending-question")).toBeNull();
    fireEvent.click(screen.getByTestId("chat-question-write"));
    fireEvent.change(screen.getByRole("textbox", { name: "Your answer" }), {
      target: { value: "Beta please" },
    });
    fireEvent.submit(
      screen.getByRole("textbox", { name: "Your answer" }).closest("form")!
    );
    expect(H.answerNow).toHaveBeenCalledWith(
      { blockId: "child-ask", value: "Beta please", label: "Beta please" },
      expect.any(Object)
    );
    expect(H.send).not.toHaveBeenCalled();
    expect(screen.getByTestId("chat-composer-routing").textContent).toBe(
      "To: demo"
    );
  });

  it("keeps a custom draft on its question when a newer question arrives", () => {
    H.entries = [
      blockEntry(
        block({
          id: "q1",
          text: "Branch?",
          body: questionBody([{ label: "main" }], { allowFreeform: true }),
        })
      ),
    ];
    const { rerender } = renderPane();
    fireEvent.click(screen.getByTestId("chat-question-write"));
    fireEvent.change(screen.getByRole("textbox", { name: "Your answer" }), {
      target: { value: "release/2.0" },
    });
    H.entries = [
      ...H.entries,
      blockEntry(
        block({
          id: "q2",
          text: "Platform?",
          body: questionBody([{ label: "web" }], { allowFreeform: true }),
        })
      ),
    ];
    rerender(
      <ChatPane
        agentId="agt_1"
        agent={agent}
        active={true}
        openLightbox={vi.fn()}
        isMobile={false}
      />
    );
    fireEvent.submit(
      screen.getByRole("textbox", { name: "Your answer" }).closest("form")!
    );
    expect(H.answerNow).toHaveBeenCalledWith(
      { blockId: "q1", value: "release/2.0", label: "release/2.0" },
      expect.any(Object)
    );
    expect(screen.queryByTestId("chat-reply-context")).toBeNull();
  });

  it("does not offer the reply context for an option-only question", () => {
    H.entries = [
      blockEntry(
        block({
          id: "q1",
          text: "Pick one",
          body: questionBody([{ label: "A" }, { label: "B" }]),
        })
      ),
    ];
    renderPane();
    expect(screen.queryByTestId("chat-reply-context")).toBeNull();
  });
});

describe("ChatPane running turn", () => {
  /** The newest turn's block: empty text until it settles. */
  function turn(
    overrides: Partial<ChatTurnEntry> = {},
    text = ""
  ): StreamEntry {
    return turnRow({
      id: "turn:1",
      text,
      createdAt: "2026-09-02T10:00:00.000Z",
      turn: {
        updatedAt: "2026-09-02T10:00:05.000Z",
        prompt: { source: "chat", text: "run the tests", attachments: [] },
        trace: {
          startedAt: "2026-09-02T10:00:00.000Z",
          steps: [],
        },
        result: { text: "", streaming: true },
        settled: false,
        interrupted: false,
        ...overrides,
      },
    });
  }

  it("offers Stop for the server's open turn, and cancels it through the runtime", async () => {
    H.entries = [turn()];
    renderPane({
      agent: { ...agent, currentTurn: { blockId: "turn:1", threadId: null } },
    });
    const stop = screen.getByTestId("chat-stop-turn");
    vi.mocked(api).mockClear();
    fireEvent.click(stop);
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith("/api/v1/agents/agt_1/runtime/cancel", {
        method: "POST",
      })
    );
  });

  it("uses the same composer control to choose between active agents", async () => {
    const current = {
      ...agent,
      currentTurn: { blockId: "turn:1", threadId: null },
    };
    const other = {
      ...agent,
      id: "agt_2",
      name: "Second agent",
      currentTurn: { blockId: "turn:2", threadId: null },
    };
    renderPane({ agent: current, agents: [current, other] });
    vi.mocked(api).mockClear();
    fireEvent.pointerDown(
      screen.getByTestId("chat-stop-turn"),
      new MouseEvent("pointerdown", { bubbles: true, button: 0 })
    );
    expect(
      (await screen.findByTestId("chat-stop-agent-agt_1")).textContent
    ).toContain("current");
    expect(screen.getByTestId("chat-stop-agent-agt_2").textContent).toContain(
      "Second agent"
    );
    expect(api).not.toHaveBeenCalledWith(
      "/api/v1/agents/agt_1/runtime/cancel",
      { method: "POST" }
    );
    fireEvent.click(screen.getByTestId("chat-stop-agent-agt_2"));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith("/api/v1/agents/agt_2/runtime/cancel", {
        method: "POST",
      })
    );
  });

  it("disables Stop once the newest turn has settled", () => {
    H.entries = [
      turn(
        {
          settled: true,
          trace: {
            startedAt: "2026-09-02T10:00:00.000Z",
            endedAt: "2026-09-02T10:00:05.000Z",
            steps: [],
          },
          result: { text: "done", streaming: false },
        },
        "done"
      ),
    ];
    renderPane();
    const stop = screen.getByTestId("chat-stop-turn") as HTMLButtonElement;
    expect(stop.disabled).toBe(true);
    expect(stop.getAttribute("aria-haspopup")).toBeNull();
    expect(screen.getByText("done")).toBeTruthy();
  });

  it("does not offer Stop for a stale unsettled row after the server closed its turn", () => {
    H.entries = [turn()];
    renderPane({ agent: { ...agent, currentTurn: null } });
    expect(
      screen.getByTestId("chat-stop-turn").getAttribute("aria-label")
    ).toBe("No active turns");
    expect(
      (screen.getByTestId("chat-stop-turn") as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it("shows the newest turn's plan above the composer while work is left", () => {
    H.entries = [
      turn({
        plan: [
          {
            content: "write the test",
            status: "completed",
            priority: "medium",
          },
          {
            content: "make it pass",
            status: "in_progress",
            priority: "medium",
          },
        ],
      }),
    ];
    renderPane();
    expect(screen.getByTestId("harness-tasks")).toBeTruthy();
  });
});

describe("ChatPane following", () => {
  it.each([
    ["shrink and clamp", 796, 996, true],
    ["shrink before scroll event", 560, 760, true],
    ["coalesced shrink and regrowth", 796, 1000, true],
    ["scroll within the buffer", 740, 1000, true],
    ["scroll beyond the buffer", 600, 1000, false],
  ] as const)(
    "handles %s before new content",
    (scenario, top, shrunkHeight, tails) => {
      H.entries = [blockEntry(block({ id: "first", text: "first" }))];
      const props = {
        agentId: "agt_1",
        agent,
        active: true,
        openLightbox: vi.fn(),
        isMobile: false,
      };
      const { rerender, unmount } = renderPane(props);
      const scroll = screen.getByTestId("chat-scroll");
      endOpeningHold(scroll);
      let height = 1000;
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, get: () => height },
        clientHeight: { configurable: true, value: 200 },
        scrollTop: { configurable: true, value: 800, writable: true },
      });
      vi.mocked(Element.prototype.scrollTo).mockImplementation(function (
        this: HTMLElement
      ) {
        this.scrollTop = this.scrollHeight - this.clientHeight;
      });
      fireEvent.scroll(scroll);
      height = shrunkHeight;
      scroll.scrollTop = top;
      if (scenario === "shrink before scroll event") fireEvent.load(scroll);
      else fireEvent.scroll(scroll);
      height = 1400;
      H.entries = [
        ...H.entries,
        blockEntry(block({ id: "next", text: "next" })),
      ];
      rerender(<ChatPane {...props} />);
      expect(scroll.scrollTop).toBe(tails ? 1200 : top);
      expect(
        screen
          .queryByTestId("chat-jump-to-bottom")
          ?.getAttribute("data-pending") ?? null
      ).toBe(tails ? null : "true");
      unmount();
    }
  );

  it.each([0, 65])(
    "handles a viewport-only shrink %ipx above bottom",
    (gap) => {
      const observers: Array<{
        callback: ResizeObserverCallback;
        targets: Set<Element>;
      }> = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          targets = new Set<Element>();
          constructor(public callback: ResizeObserverCallback) {
            observers.push(this);
          }
          observe(target: Element) {
            this.targets.add(target);
          }
          unobserve(target: Element) {
            this.targets.delete(target);
          }
          disconnect() {
            this.targets.clear();
          }
        }
      );
      let clientHeight = 200;
      const heightMock = vi
        .spyOn(HTMLElement.prototype, "scrollHeight", "get")
        .mockReturnValue(1000);
      const clientMock = vi
        .spyOn(HTMLElement.prototype, "clientHeight", "get")
        .mockImplementation(() => clientHeight);
      vi.mocked(Element.prototype.scrollTo).mockImplementation(function (
        this: HTMLElement
      ) {
        this.scrollTop = this.scrollHeight - this.clientHeight;
      });
      H.entries = [blockEntry(block({ id: "first", text: "first" }))];
      const { unmount } = renderPane();
      try {
        const scroll = screen.getByTestId("chat-scroll");
        endOpeningHold(scroll);
        const observer = observers.find(
          (observer) =>
            observer.targets.has(scroll) &&
            observer.targets.has(scroll.firstElementChild!)
        )!;
        expect(observer).toBeTruthy();
        scroll.scrollTop = 800 - gap;
        clientHeight = 184;
        act(() => observer.callback([], observer as unknown as ResizeObserver));
        expect(scroll.scrollTop).toBe(gap === 0 ? 816 : 735);
        // Another viewport shrink uses the most recently observed viewport.
        clientHeight = 168;
        act(() => observer.callback([], observer as unknown as ResizeObserver));
        expect(scroll.scrollTop).toBe(gap === 0 ? 832 : 735);
      } finally {
        unmount();
        heightMock.mockRestore();
        clientMock.mockRestore();
        vi.unstubAllGlobals();
      }
    }
  );

  it.each([740, 200])("uses geometry after reopening at %ipx", (top) => {
    rememberChatScrollPosition("agt_1", {
      following: false,
      anchors: [{ entryId: "first", offset: -top }],
    });
    let height = 1000;
    const heightMock = vi
      .spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockImplementation(() => height);
    const clientMock = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(200);
    vi.mocked(Element.prototype.scrollTo).mockImplementation(function (
      this: HTMLElement
    ) {
      this.scrollTop = this.scrollHeight - this.clientHeight;
    });
    H.entries = [blockEntry(block({ id: "first", text: "first" }))];
    const props = {
      agentId: "agt_1",
      agent,
      active: false,
      openLightbox: vi.fn(),
      isMobile: false,
    };
    const { rerender, unmount } = renderPane(props);
    try {
      const scroll = screen.getByTestId("chat-scroll");
      expect(scroll.scrollTop).toBe(top);
      height = 1400;
      H.entries = [
        ...H.entries,
        blockEntry(block({ id: "next", text: "next" })),
      ];
      rerender(<ChatPane {...props} />);
      expect(scroll.scrollTop).toBe(top === 740 ? 1200 : top);
      expect(
        screen
          .queryByTestId("chat-jump-to-bottom")
          ?.getAttribute("data-pending") ?? null
      ).toBe(top === 740 ? null : "true");
    } finally {
      unmount();
      heightMock.mockRestore();
      clientMock.mockRestore();
    }
  });

  it("keeps following the next agent post after a delayed bottom-scroll event", async () => {
    H.entries = [blockEntry(block({ id: "first", text: "first" }))];
    const props = {
      agentId: "agt_1",
      agent,
      active: true,
      openLightbox: vi.fn(),
      isMobile: false,
    };
    const { rerender, unmount } = renderPane(props);
    const scroll = screen.getByTestId("chat-scroll");
    endOpeningHold(scroll);
    let height = 1000;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, value: 800, writable: true },
    });
    vi.mocked(Element.prototype.scrollTo).mockImplementation(function (
      this: HTMLElement
    ) {
      this.scrollTop = this.scrollHeight - this.clientHeight;
    });

    fireEvent.scroll(scroll);
    // Sending from history restores following and scrolls the user's arrival.
    scroll.scrollTop = 100;

    fireEvent.scroll(scroll);
    typeAndSend("next");
    await waitFor(() => expect(H.send).toHaveBeenCalled());
    H.entries = [
      ...H.entries,
      blockEntry(block({ id: "user", authorKind: "user", text: "next" })),
    ];
    rerender(<ChatPane {...props} />);
    expect(scroll.scrollTop).toBe(800);
    // Content grows after scrollTo but before the browser delivers its event.
    height = 1400;
    fireEvent.scroll(scroll);
    vi.mocked(Element.prototype.scrollTo).mockClear();
    H.entries = [
      ...H.entries,
      blockEntry(block({ id: "reply", text: "agent reply" })),
    ];
    rerender(<ChatPane {...props} />);
    expect(scroll.scrollTop).toBe(1200);
    expect(Element.prototype.scrollTo).toHaveBeenCalled();
    // A real upward scroll still stops following successive arrivals.
    scroll.scrollTop = 500;

    fireEvent.scroll(scroll);
    H.entries = [
      ...H.entries,
      blockEntry(block({ id: "later", text: "later" })),
    ];
    rerender(<ChatPane {...props} />);
    expect(scroll.scrollTop).toBe(500);
    expect(screen.getByTestId("chat-jump-to-bottom")).toBeTruthy();
    unmount();
  });

  it.each([
    ["finishes a jump that stopped short", false],
    ["leaves a jump the reader took over", true],
  ] as const)("%s", (_scenario, interrupted) => {
    H.entries = [blockEntry(block({ id: "first", text: "first" }))];
    const { unmount } = renderPane();
    const scroll = screen.getByTestId("chat-scroll");
    endOpeningHold(scroll);
    let height = 1000;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, value: 0, writable: true },
    });
    vi.useFakeTimers();
    try {
      fireEvent.scroll(scroll);
      // The smooth scroll is cut off partway, as a windowed row measuring
      // on the way down does by writing scrollTop, and the bottom moves on.
      vi.mocked(Element.prototype.scrollTo).mockImplementation(function (
        this: HTMLElement,
        options?: ScrollToOptions | number
      ) {
        if (typeof options === "object" && options.behavior === "smooth") {
          this.scrollTop = 500;
          height = 3000;
        } else {
          this.scrollTop = this.scrollHeight - this.clientHeight;
        }
      });
      fireEvent.click(screen.getByTestId("chat-jump-to-bottom"));
      fireEvent.scroll(scroll);
      if (interrupted) fireEvent.wheel(scroll);
      act(() => vi.advanceTimersByTime(200));
      expect(scroll.scrollTop).toBe(interrupted ? 500 : 2800);
    } finally {
      vi.useRealTimers();
      unmount();
    }
  });
});

describe("ChatPane scroll memory", () => {
  /** jsdom has no layout; hand the pane the geometry it reads. */
  function stubLayout(scrollTop: number) {
    const scroll = screen.getByTestId("chat-scroll");
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, value: scrollTop, writable: true },
    });
    scroll.getBoundingClientRect = () => ({ top: 0, bottom: 200 }) as DOMRect;
    const rows = [
      ...scroll.querySelectorAll<HTMLElement>("[data-chat-entry-id]"),
    ];
    rows.forEach((row, i) => {
      // Rows 100px tall, stacked, shifted by however far the feed is scrolled.
      row.getBoundingClientRect = () =>
        ({
          top: i * 100 - scrollTop,
          bottom: i * 100 + 100 - scrollTop,
        }) as DOMRect;
    });
    return scroll;
  }

  it("records the rows on screen when the reader leaves", () => {
    H.entries = [
      blockEntry(block({ id: "m1", text: "one" })),
      blockEntry(block({ id: "m2", text: "two" })),
      blockEntry(block({ id: "m3", text: "three" })),
    ];
    const { unmount } = renderPane();
    const scroll = stubLayout(250);

    fireEvent.scroll(scroll);
    unmount();

    // 250px down: the first two rows are above the fold, so the reader is
    // parked on the third, 50px of it scrolled past.
    expect(readChatScrollPosition("agt_1")).toEqual({
      following: false,
      anchors: [{ entryId: "m3", offset: -50 }],
    });
  });

  it("keeps recording through a long scroll, not only at its ends", () => {
    vi.useFakeTimers();
    try {
      H.entries = [
        blockEntry(block({ id: "m1", text: "one" })),
        blockEntry(block({ id: "m2", text: "two" })),
        blockEntry(block({ id: "m3", text: "three" })),
      ];
      const { unmount } = renderPane();
      // One unbroken fling: every event resets the trailing timer, so it
      // never fires, and the reader switches away mid-gesture. What is
      // recorded must not be the position from the start of the gesture.

      fireEvent.scroll(stubLayout(50));
      vi.advanceTimersByTime(REMEMBER_THROTTLE_MS);

      fireEvent.scroll(stubLayout(150));
      vi.advanceTimersByTime(REMEMBER_THROTTLE_MS);

      fireEvent.scroll(stubLayout(250));
      unmount();

      expect(readChatScrollPosition("agt_1")?.anchors[0]).toEqual({
        entryId: "m3",
        offset: -50,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays following when the reader leaves from the bottom", () => {
    H.entries = [blockEntry(block({ id: "m1", text: "one" }))];
    const { unmount } = renderPane();
    const scroll = stubLayout(800);

    fireEvent.scroll(scroll);
    unmount();

    expect(readChatScrollPosition("agt_1")?.following).toBe(true);
  });

  it("reopens on the remembered row instead of the newest message", () => {
    rememberChatScrollPosition("agt_1", {
      following: false,
      anchors: [{ entryId: "m2", offset: -50 }],
    });
    H.entries = [
      blockEntry(block({ id: "m1", text: "one" })),
      blockEntry(block({ id: "m2", text: "two" })),
    ];

    renderPane();

    // Rects are all zero here, so the row sits 50px above where it was left.
    expect(screen.getByTestId("chat-scroll").scrollTop).toBe(50);
    expect(Element.prototype.scrollTo).not.toHaveBeenCalled();
  });

  it("falls back to a lower row when the top one no longer exists", () => {
    // The row the reader was on is gone (rolled off the loaded page, or
    // deleted); the next remembered row below it stands in.
    rememberChatScrollPosition("agt_1", {
      following: false,
      anchors: [
        { entryId: "status-that-moved-on", offset: -20 },
        { entryId: "m2", offset: -50 },
      ],
    });
    H.entries = [
      blockEntry(block({ id: "m1", text: "one" })),
      blockEntry(block({ id: "m2", text: "two" })),
    ];

    renderPane();

    expect(screen.getByTestId("chat-scroll").scrollTop).toBe(50);
    expect(Element.prototype.scrollTo).not.toHaveBeenCalled();
  });

  it("opens at the newest message when every remembered row is gone", () => {
    rememberChatScrollPosition("agt_1", {
      following: false,
      anchors: [{ entryId: "rolled-off", offset: -50 }],
    });
    H.entries = [blockEntry(block({ id: "m1", text: "one" }))];

    renderPane();

    expect(Element.prototype.scrollTo).toHaveBeenCalled();
  });

  it("keeps the position in local storage, so a reload finds it", () => {
    rememberChatScrollPosition("agt_1", {
      following: false,
      anchors: [{ entryId: "m1", offset: 12 }],
    });
    expect(
      JSON.parse(window.localStorage.getItem("dispatch:chat-scroll:agt_1")!)
    ).toEqual({ following: false, anchors: [{ entryId: "m1", offset: 12 }] });
  });

  it("forgets the agents nobody has looked at in longest", () => {
    for (let i = 0; i < 60; i += 1) {
      rememberChatScrollPosition(`agt_${i}`, {
        following: false,
        anchors: [{ entryId: `m${i}`, offset: 0 }],
      });
    }

    expect(readChatScrollPosition("agt_0")).toBeNull();
    expect(readChatScrollPosition("agt_9")).toBeNull();
    expect(readChatScrollPosition("agt_10")?.anchors[0]?.entryId).toBe("m10");
    expect(readChatScrollPosition("agt_59")?.anchors[0]?.entryId).toBe("m59");
  });
});

describe("launch-thread activity visibility", () => {
  const reply = {
    ...blockEntry(
      block({
        id: "child-launch-reply",
        author: { kind: "agent", agentId: "child" },
        threadId: "launch",
        replyTo: "launch",
        text: "Child progress",
      })
    ),
    launchThread: true,
  };
  it("shows launch-thread replies in a directly selected child with the toggle off", () => {
    expect(
      visibleStreamEntries(
        [reply],
        { agentId: "child", rootId: "root", descendants: new Set() },
        false
      )
    ).toEqual([reply]);
  });
  it("keeps own replies in non-launch threads out of a directly selected child's column", () => {
    const ordinary = { ...reply, launchThread: undefined };
    expect(
      visibleStreamEntries(
        [ordinary],
        { agentId: "child", rootId: "root", descendants: new Set() },
        false
      )
    ).toEqual([]);
  });
  it("shows child thread activity in the root only when enabled", () => {
    const view = {
      agentId: "root",
      rootId: "root",
      descendants: new Set(["child"]),
    };
    expect(visibleStreamEntries([reply], view, false)).toEqual([]);
    expect(visibleStreamEntries([reply], view, true)).toEqual([reply]);
  });
});

describe("isMainColumnEntry", () => {
  it("keeps authorized child asks visible", () => {
    const ask = blockEntry(
      block({
        id: "ask",
        author: { kind: "agent", agentId: "child" },
        threadId: "launch",
        replyTo: "launch",
        body: questionBody([{ label: "Yes" }]),
      })
    );
    expect(isMainColumnEntry(ask)).toBe(true);
    expect(
      filterStreamView(
        [ask],
        { agentId: "root", rootId: "root", descendants: new Set(["child"]) },
        false
      )
    ).toEqual([ask]);
    expect(
      isMainColumnEntry({
        ...ask,
        block: { ...ask.block, kind: "text", data: {} },
      } as StreamEntry)
    ).toBe(false);
  });

  it("leaves a turn a thread reply opened to the drawer", () => {
    const plain = turnEntry("turn:1", "agt_1", "2026-09-02T10:00:00.000Z");
    expect(isMainColumnEntry(plain)).toBe(true);
    // Its answer block lands in the thread, as any reply does.
    expect(
      isMainColumnEntry({
        ...plain,
        block: { ...plain.block, threadId: "root", replyTo: "r1" },
      })
    ).toBe(false);
  });
});

describe("ChatPane threads", () => {
  function LocationProbe() {
    const location = useLocation();
    return <div data-testid="location-search">{location.search}</div>;
  }

  function renderWithUrl(search: string) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/agents/agt_1${search}`]}>
          <ChatPane
            agentId="agt_1"
            agent={agent}
            active={true}
            openLightbox={vi.fn()}
            isMobile={false}
          />
          <LocationProbe />
        </MemoryRouter>
      </QueryClientProvider>
    );
  }

  const root = block({
    id: "root",
    text: "Plan",
    replyCount: 3,
    lastReplyAt: "2026-09-02T10:05:00.000Z",
    unreadReplies: 2,
    repliers: [{ kind: "user" }, { kind: "agent", agentId: "agt_1" }],
  });

  it("shows a reply line on a threaded block and puts the thread into the URL for the drawer", () => {
    H.entries = [blockEntry(root)];
    H.threadRoot = root;
    renderWithUrl("");
    const line = screen.getByTestId("chat-thread-line");
    expect(line.textContent).toContain("3 replies");
    expect(line.textContent).toContain("last");
    // The row shows who wrote in the thread and what is new in it.
    expect(
      line.querySelectorAll('[data-testid="chat-thread-replier"]')
    ).toHaveLength(2);
    expect(screen.getByTestId("chat-thread-unread").textContent).toBe("2 new");
    fireEvent.click(line);
    expect(screen.getByTestId("location-search").textContent).toBe(
      "?thread=root"
    );
    // The thread itself is the drawer's, not the pane's.
    expect(screen.queryByTestId("chat-thread-panel")).toBeNull();
  });

  it("leaves the composer unfocused while a thread is open in the drawer", () => {
    H.entries = [blockEntry(root)];
    H.threadRoot = root;
    renderWithUrl("?thread=root&finding=f1");
    expect(screen.queryByTestId("chat-thread-panel")).toBeNull();
    expect(document.activeElement).not.toBe(
      screen.getByTestId("chat-composer-input")
    );
  });

  it("keeps replies out of the main column", () => {
    H.entries = [
      blockEntry(root),
      blockEntry(
        block({
          id: "r1",
          authorKind: "user",
          text: "a reply",
          threadId: "root",
          replyTo: "root",
          createdAt: "2026-09-02T10:05:00.000Z",
        })
      ),
    ];
    renderWithUrl("");
    expect(
      screen
        .getAllByTestId("chat-message")
        .map((p) => p.getAttribute("data-block-id"))
    ).toEqual(["root"]);
  });
});

describe("ChatPane jump to a block", () => {
  /** A turn still running with nothing to say: the feed's status line. */
  function pendingTurn(id: string, agentId: string, at: string): StreamEntry {
    return turnRow({
      id,
      author: { kind: "agent", agentId },
      text: "",
      createdAt: at,
      turn: {
        prompt: { source: "chat", text: `prompt ${id}`, attachments: [] },
        settled: false,
        trace: { startedAt: at, steps: [] },
      },
    });
  }

  /** Navigates like a sidebar row does: the URL plus a fresh nonce. */
  let jump: ((blockId: string) => void) | null = null;
  function JumpProbe() {
    const navigate = useNavigate();
    jump = (blockId: string) =>
      navigate(
        { pathname: "/agents/agt_1", search: `?block=${blockId}` },
        { state: { blockJump: `${Math.random()}` } }
      );
    return null;
  }

  function renderAt(search: string) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const pane = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/agents/agt_1${search}`]}>
          <ChatPane
            agentId="agt_1"
            agent={agent}
            active={true}
            openLightbox={vi.fn()}
            isMobile={false}
          />
          <JumpProbe />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const result = render(pane());
    // A fresh element each time, so the pane renders again and reads the
    // feed as it now is.
    return { ...result, rerenderPane: () => result.rerender(pane()) };
  }

  /** Rows 100px tall in a 200px view; the feed has no layout otherwise. */
  function stubLayout() {
    const scroll = screen.getByTestId("chat-scroll");
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 200 },
    });
    scroll.getBoundingClientRect = () => ({ top: 0, bottom: 200 }) as DOMRect;
    return scroll;
  }

  function rowOf(id: string): HTMLElement {
    return document.querySelector<HTMLElement>(`[data-chat-entry-id="${id}"]`)!;
  }

  function placeRow(id: string, top: number, scroll: HTMLElement) {
    rowOf(id).getBoundingClientRect = () =>
      ({
        top: top - scroll.scrollTop,
        bottom: top + 40 - scroll.scrollTop,
        height: 40,
      }) as DOMRect;
  }

  const older = [
    blockEntry(block({ id: "m1", text: "one" })),
    blockEntry(block({ id: "m2", text: "two" })),
  ];

  it("scrolls to a running turn's status line and marks it", () => {
    getDefaultStore().set(chatShowProgressTextAtom, true);
    H.entries = [
      ...older,
      pendingTurn("t1", "agt_1", "2026-09-02T10:01:00.000Z"),
    ];
    renderAt("");
    const scroll = stubLayout();
    scroll.scrollTop = 0;
    placeRow("t1", 500, scroll);
    expect(screen.getByTestId("chat-pending-turn")).toBeTruthy();

    act(() => jump!("t1"));

    // Centred: 500px down, a 40px row in a 200px view.
    expect(scroll.scrollTop).toBe(500 - 80);
    expect(rowOf("t1").hasAttribute("data-jump-flash")).toBe(true);
  });

  it("jumps from a link on a cold load", () => {
    H.entries = [
      ...older,
      pendingTurn("t1", "agt_1", "2026-09-02T10:01:00.000Z"),
    ];
    renderAt("?block=t1");
    expect(rowOf("t1").hasAttribute("data-jump-flash")).toBe(true);
    // Not pinned to the newest message after the jump.
    expect(screen.queryByTestId("chat-jump-to-bottom")).toBeNull();
  });

  it("keeps a cold-load jump where it lands, not at the bottom opened at", () => {
    H.entries = [
      ...older,
      pendingTurn("t1", "agt_1", "2026-09-02T10:01:00.000Z"),
    ];
    const heightMock = vi
      .spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockReturnValue(1000);
    const clientMock = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(200);
    vi.mocked(Element.prototype.scrollTo).mockImplementation(function (
      this: HTMLElement
    ) {
      this.scrollTop = this.scrollHeight - this.clientHeight;
    });
    try {
      renderAt("?block=t1");
      expect(rowOf("t1").hasAttribute("data-jump-flash")).toBe(true);
      // The jump's own scroll lands mid-feed, inside the opening hold.
      const scroll = screen.getByTestId("chat-scroll");
      scroll.scrollTop = 300;
      fireEvent.scroll(scroll);
      expect(scroll.scrollTop).toBe(300);
    } finally {
      heightMock.mockRestore();
      clientMock.mockRestore();
    }
  });

  it("waits for a target that is not in the feed yet", () => {
    H.entries = [...older];
    const { rerenderPane } = renderAt("?block=t1");
    expect(document.querySelector("[data-jump-flash]")).toBeNull();

    H.entries = [
      ...older,
      pendingTurn("t1", "agt_1", "2026-09-02T10:01:00.000Z"),
    ];
    rerenderPane();

    expect(rowOf("t1").hasAttribute("data-jump-flash")).toBe(true);
  });

  it("jumps again when the same row is clicked again", () => {
    H.entries = [
      ...older,
      pendingTurn("t1", "agt_1", "2026-09-02T10:01:00.000Z"),
    ];
    renderAt("");
    const scroll = stubLayout();
    placeRow("t1", 500, scroll);
    act(() => jump!("t1"));
    expect(scroll.scrollTop).toBe(420);

    // The reader scrolls away; the same URL is asked for again.
    scroll.scrollTop = 0;
    placeRow("t1", 500, scroll);
    act(() => jump!("t1"));
    expect(scroll.scrollTop).toBe(420);
  });

  it("follows the reader's own message to the bottom after a jump", async () => {
    H.entries = [
      ...older,
      pendingTurn("t1", "agt_1", "2026-09-02T10:01:00.000Z"),
    ];
    const { rerenderPane } = renderAt("");
    const scroll = stubLayout();
    placeRow("t1", 500, scroll);
    act(() => jump!("t1"));
    expect(scroll.scrollTop).toBe(420);

    // Held at the jumped-to row, the reader sends without scrolling down.
    vi.mocked(Element.prototype.scrollTo).mockClear();
    typeAndSend("next");
    await waitFor(() => expect(H.send).toHaveBeenCalled());
    H.entries = [
      ...H.entries,
      blockEntry(
        block({
          id: "u1",
          authorKind: "user",
          text: "next",
          createdAt: "2026-09-02T10:02:00.000Z",
        })
      ),
    ];
    rerenderPane();

    expect(Element.prototype.scrollTo).toHaveBeenCalledWith({
      top: 1_000,
      behavior: "auto",
    });
  });

  it("does not jump again on its own once the reader moved on", () => {
    H.entries = [
      ...older,
      pendingTurn("t1", "agt_1", "2026-09-02T10:01:00.000Z"),
    ];
    const { rerenderPane } = renderAt("");
    const scroll = stubLayout();
    placeRow("t1", 500, scroll);
    act(() => jump!("t1"));
    scroll.scrollTop = 0;

    // A live update re-renders the feed; the request was already served.
    H.entries = [...H.entries];
    rerenderPane();
    expect(scroll.scrollTop).toBe(0);
  });
});

describe("empty turn pane projection", () => {
  it("uses the same visibility for navigation and keeps rows needed for folding", () => {
    const empty = turnRow({ id: "empty", text: "" });
    const owner = turnRow({ id: "owner", text: "" });
    const artifact = blockEntry(
      block({
        id: "artifact",
        createdAt: owner.at,
        attachments: [{ type: "link", url: "https://example.com" }],
      })
    );
    expect(visibleStreamEntries([empty], null, false)).toEqual([]);
    expect(visibleStreamEntries([empty, owner, artifact], null, false)).toEqual(
      [owner, artifact]
    );
    owner.block.replyCount = 1;
    expect(visibleStreamEntries([owner], null, false)).toEqual([owner]);
  });
});

it("keeps a reader's place during background work and supports temporary inspection", async () => {
  const first = blockEntry(block({ id: "first", text: "Earlier answer" }));
  const quiet = turnRow({
    id: "quiet",
    text: "Background output",
    turn: { settled: false },
  });
  Object.assign(quiet.block, { data: { backgroundTurn: "PR #42" } });
  H.entries = [first];
  const props = {
    agentId: "agt_1",
    agent,
    active: true,
    openLightbox: vi.fn(),
    isMobile: false,
  };
  const { rerender } = renderPane(props);
  const scroll = screen.getByTestId("chat-scroll");
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 200 },
    scrollTop: { configurable: true, value: 200, writable: true },
  });
  fireEvent.scroll(scroll);
  H.entries = [first, quiet];
  rerender(<ChatPane {...props} />);
  expect(scroll.scrollTop).toBe(200);
  expect(
    screen.getByTestId("chat-jump-to-bottom").getAttribute("data-pending")
  ).toBeNull();
  expect(document.querySelector('[data-chat-entry-id="quiet"]')).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Inspect background turn" })
  );
  const revealed = document.querySelector('[data-chat-entry-id="quiet"]');
  expect(revealed?.hasAttribute("data-jump-flash")).toBe(true);
  expect(revealed?.classList.contains("animate-chat-enter")).toBe(false);
  fireEvent.click(
    screen.getByRole("button", { name: "Close background turn" })
  );
  expect(document.querySelector('[data-chat-entry-id="quiet"]')).toBeNull();
  expect(scroll.scrollTop).toBe(200);
});

it("keeps the inspected response closable through settlement and a new background turn", () => {
  function background(id: string, label: string, settled: boolean) {
    const entry = turnRow({ id, text: "Checking", turn: { settled } });
    Object.assign(entry.block, { data: { backgroundTurn: label } });
    return entry;
  }
  const props = {
    agentId: "agt_1",
    agent,
    active: true,
    openLightbox: vi.fn(),
    isMobile: false,
  };
  H.entries = [background("first", "Scheduled message", false)];
  const { rerender } = renderPane(props);
  const inspect = () =>
    screen.getByRole("button", { name: "Inspect background turn" });
  const close = () =>
    screen.getByRole("button", { name: "Close background turn" });
  const glyph = '[data-testid="harness-turn-live"]';
  expect(inspect().querySelector(glyph)).toBeTruthy();
  fireEvent.click(inspect());
  const settled = background("first", "Scheduled message", true);
  H.entries = [settled];
  rerender(<ChatPane {...props} />);
  expect(close().textContent).toContain("Close activity");
  expect(close().querySelector(glyph)).toBeNull();
  H.entries = [settled, background("next", "PR #42", false)];
  rerender(<ChatPane {...props} />);
  expect(close().textContent).toContain("Scheduled message");
  expect(document.querySelector('[data-chat-entry-id="first"]')).toBeTruthy();
  expect(document.querySelector('[data-chat-entry-id="next"]')).toBeNull();
  fireEvent.click(close());
  expect(document.querySelector('[data-chat-entry-id="first"]')).toBeNull();
  expect(inspect().textContent).toContain("PR #42");
  expect(inspect().querySelector(glyph)).toBeTruthy();
});

it("does not report a new message when an empty settled tail disappears", () => {
  const first = blockEntry(block({ id: "first", text: "first" }));
  H.entries = [
    first,
    turnRow({ id: "wake", text: "", turn: { settled: false } }),
  ];
  const props = {
    agentId: "agt_1",
    agent,
    active: true,
    openLightbox: vi.fn(),
    isMobile: false,
  };
  const { rerender } = renderPane(props);
  const scroll = screen.getByTestId("chat-scroll");
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 200 },
    scrollTop: { configurable: true, value: 200, writable: true },
  });
  fireEvent.scroll(scroll);
  H.entries = [first, turnRow({ id: "wake", text: "" })];
  rerender(<ChatPane {...props} />);
  expect(scroll.scrollTop).toBe(200);
  expect(
    screen.getByTestId("chat-jump-to-bottom").getAttribute("data-pending")
  ).toBeNull();
  expect(document.querySelector('[data-chat-entry-id="wake"]')).toBeNull();
  H.entries = [first, turnRow({ id: "wake", text: "Late visible answer" })];
  rerender(<ChatPane {...props} />);
  expect(
    screen.getByTestId("chat-jump-to-bottom").getAttribute("data-pending")
  ).toBe("true");
  expect(scroll.scrollTop).toBe(200);
});

describe("settlement bookkeeping with hidden history", () => {
  it("initializes from hidden settled history and only targets visible substantive answers", () => {
    const history = turnRow({ id: "empty-history", text: "" });
    const active = turnRow({
      id: "real",
      text: "",
      turn: { settled: false, result: { text: "Streaming", streaming: true } },
    });
    const seen = new Set<string>();
    const initial = [history, active];
    expect(
      landedTurn(
        initial,
        "agt_1",
        seen,
        visibleStreamEntries(initial, null, false)
      )
    ).toBeNull();
    expect(seen.has(history.id)).toBe(true);
    const answer = turnRow({
      id: "real",
      text: "",
      turn: { result: { text: "Final answer", streaming: false } },
    });
    const hidden = turnRow({
      id: "new-empty",
      text: "Stale snapshot",
      turn: { result: { text: "", streaming: false } },
    });
    const settled = [history, answer, hidden];
    expect(
      landedTurn(
        settled,
        "agt_1",
        seen,
        visibleStreamEntries(settled, null, false)
      )
    ).toBe(answer);
    expect(seen.has(hidden.id)).toBe(true);
    expect(
      landedTurn(
        settled,
        "agt_1",
        seen,
        visibleStreamEntries(settled, null, false)
      )
    ).toBeNull();
  });

  it("lands a tall settled reply at its start after hidden empty history", () => {
    const history = turnRow({ id: "empty-history", text: "" });
    H.entries = [
      history,
      turnRow({
        id: "real",
        text: "",
        turn: { settled: false, result: null },
      }),
    ];
    const props = {
      agentId: "agt_1",
      agent,
      active: true,
      openLightbox: vi.fn(),
      isMobile: false,
    };
    const { rerender } = renderPane(props);
    const scroll = screen.getByTestId("chat-scroll");
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, value: 800, writable: true },
    });
    const geometry = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this === scroll)
          return { top: 0, bottom: 200, height: 200 } as DOMRect;
        if (
          this.dataset.testid === "chat-message" &&
          this.dataset.blockId === "real"
        ) {
          return {
            top: 400 - scroll.scrollTop,
            bottom: 1000 - scroll.scrollTop,
            height: 600,
          } as DOMRect;
        }
        return { top: 0, bottom: 0, height: 0 } as DOMRect;
      });
    try {
      fireEvent.scroll(scroll);
      H.entries = [history, turnRow({ id: "real", text: "Final long answer" })];
      rerender(<ChatPane {...props} />);
      expect(scroll.scrollTop).toBe(392);
      expect(
        document.querySelector('[data-chat-entry-id="empty-history"]')
      ).toBeNull();
    } finally {
      geometry.mockRestore();
    }
  });
});

describe("ChatPane tall reply landing", () => {
  const props = {
    agentId: "agt_1",
    agent,
    active: true,
    openLightbox: vi.fn(),
    isMobile: false,
  };

  /**
   * A tall reply at the bottom of a 1000px feed viewed through 200px: its
   * header sits at 400, so landing at its start means scrollTop 392.
   */
  function layOut(scroll: HTMLElement) {
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, value: 800, writable: true },
    });
    return vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this === scroll)
          return { top: 0, bottom: 200, height: 200 } as DOMRect;
        if (
          this.dataset.testid === "chat-message" &&
          this.dataset.blockId === "real"
        ) {
          return {
            top: 400 - scroll.scrollTop,
            bottom: 1000 - scroll.scrollTop,
            height: 600,
          } as DOMRect;
        }
        return { top: 0, bottom: 0, height: 0 } as DOMRect;
      });
  }

  it("leaves a reader at the end of a tall reply they followed as it streamed", () => {
    const history = turnRow({ id: "history", text: "Earlier answer" });
    const streamed = "Part one\n\nPart two\n\nPart three";
    H.entries = [
      history,
      turnRow({
        id: "real",
        text: "",
        turn: { settled: false, result: { text: streamed, streaming: true } },
      }),
    ];
    const { rerender } = renderPane(props);
    const scroll = screen.getByTestId("chat-scroll");
    const geometry = layOut(scroll);
    try {
      // The reader followed the answer down to its end.
      fireEvent.scroll(scroll);
      H.entries = [history, turnRow({ id: "real", text: streamed })];
      rerender(<ChatPane {...props} />);
      expect(scroll.scrollTop).toBe(800);
    } finally {
      geometry.mockRestore();
    }
  });

  it("lets go of a landed reply's start once the reader scrolls on", () => {
    const observers: Array<{
      callback: ResizeObserverCallback;
      targets: Set<Element>;
    }> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        targets = new Set<Element>();
        constructor(public callback: ResizeObserverCallback) {
          observers.push(this);
        }
        observe(target: Element) {
          this.targets.add(target);
        }
        unobserve(target: Element) {
          this.targets.delete(target);
        }
        disconnect() {
          this.targets.clear();
        }
      }
    );
    const history = turnRow({ id: "history", text: "Earlier answer" });
    H.entries = [
      history,
      turnRow({ id: "real", text: "", turn: { settled: false, result: null } }),
    ];
    const { rerender, unmount } = renderPane(props);
    const scroll = screen.getByTestId("chat-scroll");
    const geometry = layOut(scroll);
    try {
      fireEvent.scroll(scroll);
      H.entries = [history, turnRow({ id: "real", text: "Final long answer" })];
      rerender(<ChatPane {...props} />);
      // Landed at the reply's start, as designed.
      expect(scroll.scrollTop).toBe(392);
      // The reader scrolls down to keep reading.
      fireEvent.wheel(scroll);
      scroll.scrollTop = 600;
      fireEvent.scroll(scroll);
      // The reply's body is still settling: the content resizes.
      const content = observers.find(
        (observer) =>
          observer.targets.has(scroll) &&
          observer.targets.has(scroll.firstElementChild!)
      )!;
      expect(content).toBeTruthy();
      act(() => content.callback([], content as unknown as ResizeObserver));
      expect(scroll.scrollTop).toBe(600);
    } finally {
      geometry.mockRestore();
      unmount();
      vi.unstubAllGlobals();
    }
  });
});
