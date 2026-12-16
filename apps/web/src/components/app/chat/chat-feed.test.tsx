// @vitest-environment jsdom
import type {
  ChatAttachment,
  ChatTurnEntry,
  ChatTurnStep,
  StreamEntry,
} from "@dispatch/shared";
import { fileMedia } from "@dispatch/shared";
import {
  cleanup,
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";

import { getDefaultStore } from "jotai";
import { chatShowProgressTextAtom } from "@/lib/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  answered,
  block,
  blockEntry,
  FILE_BODY,
  findingBlock,
  launchBlock,
  questionBody,
  reaction,
  reviewBlock,
  turnEntry,
} from "@/test-utils/blocks";
import type { Agent } from "@/components/app/types";

import {
  type FeedContext,
  POST_BODY_MEASURE,
  peerDirectory,
  POST_TINT,
} from "@/components/app/chat/chat-entries";
import {
  ChatFeed,
  entryGrowthKey,
  entryVersion,
  latestAgentBlockId,
  latestOpenFreeformQuestion,
  latestUserBlockId,
  layoutFeed,
  useEnteringEntries,
} from "@/components/app/chat/chat-feed";

// A launch card reads its agent from the agents list; the list is seeded,
// never fetched.
vi.mock("@/lib/api", () => ({ api: vi.fn(() => new Promise(() => {})) }));

// Mermaid + the copy hook touch browser APIs jsdom lacks; neither is under
// test here.
vi.mock("@/components/ui/markdown-mermaid", () => ({
  MermaidBlock: () => null,
}));
vi.mock("@/components/ui/markdown-mermaid-theme", () => ({
  useMermaidTheme: () => "default",
}));

afterEach(() => {
  cleanup();
  getDefaultStore().set(chatShowProgressTextAtom, false);
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "clipboard");
});

const AGENT_ID = "agt_1";

/** An agent's post to another agent: a block with `toAgentId` set. */
function peerPost(fields: {
  id: string;
  from: string;
  to: string;
  text: string;
  at: string;
  delivered?: boolean | null;
}): StreamEntry {
  return blockEntry(
    block({
      id: fields.id,
      author: { kind: "agent", agentId: fields.from },
      toAgentId: fields.to,
      text: fields.text,
      delivered: fields.delivered === undefined ? true : fields.delivered,
      createdAt: fields.at,
    })
  );
}

/** The rendered posts addressed to another agent, whoever wrote them. */
function sidePosts(): HTMLElement[] {
  return screen
    .getAllByTestId("chat-message")
    .filter((el) => el.hasAttribute("data-to-agent"));
}

/** Peers as the feed names them. */
const REVIEWER_PEER = {
  agt_2: { name: "Reviewer", agentType: "codex", relation: "child" as const },
};

function fileAttachment(
  fields: Pick<
    Extract<ChatAttachment, { type: "file" }>,
    "fileId" | "fileName" | "sizeBytes" | "mimeType" | "media" | "caption"
  >
): ChatAttachment {
  // As the server reads it back: `media` from the file's type.
  const mimeType =
    fields.mimeType ??
    (/\.png$/i.test(fields.fileName) ? "image/png" : undefined);
  return { type: "file", media: fileMedia(mimeType), ...fields };
}

function makeCtx(
  overrides: Partial<FeedContext> = {},
  onOpenFile = vi.fn()
): FeedContext {
  return {
    agentId: AGENT_ID,
    agentName: "builder",
    agentType: "claude",
    onOpenFile,
    ...overrides,
  };
}

let queryClient = new QueryClient();

function JumpLocation() {
  const location = useLocation();
  return (
    <output data-testid="jump-location">{JSON.stringify(location)}</output>
  );
}

function feedElement(
  entries: StreamEntry[],
  ctx: FeedContext,
  onAnswer: ReturnType<typeof vi.fn>,
  extra: Partial<Parameters<typeof ChatFeed>[0]> = {}
) {
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <JumpLocation />
        <ChatFeed
          entries={entries}
          ctx={ctx}
          answeringBlockId={null}
          onAnswer={onAnswer}
          {...extra}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function renderFeed(
  entries: StreamEntry[],
  extra: Partial<Parameters<typeof ChatFeed>[0]> = {},
  ctxOverrides: Partial<FeedContext> = {},
  /** The agents list, as a launch card reads it. */
  agents: Agent[] = []
) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(["agents"], agents);
  const onAnswer = vi.fn();
  const onOpenFile = vi.fn();
  const ctx = makeCtx(ctxOverrides, onOpenFile);
  const view = render(feedElement(entries, ctx, onAnswer, extra));
  const rerenderWith = (next: StreamEntry[]) =>
    view.rerender(feedElement(next, ctx, onAnswer, extra));
  return { onAnswer, onOpenFile, rerenderWith };
}

describe("layoutFeed", () => {
  const now = new Date("2026-09-03T12:00:00.000Z");
  const at = (hhmm: string, day = "02") => `2026-09-${day}T${hhmm}:00.000Z`;

  it("groups same-author posts within five minutes and breaks on author change", () => {
    const rows = layoutFeed(
      [
        blockEntry(block({ id: "a1", createdAt: at("10:00") })),
        blockEntry(block({ id: "a2", createdAt: at("10:03") })),
        blockEntry(
          block({ id: "u1", authorKind: "user", createdAt: at("10:04") })
        ),
        blockEntry(block({ id: "a3", createdAt: at("10:05") })),
      ],
      makeCtx(),
      now
    );
    expect(
      rows.map((r) => (r.kind === "entry" ? [r.entry.id, r.grouped] : r.kind))
    ).toEqual([
      "divider",
      ["a1", false],
      ["a2", true],
      ["u1", false],
      ["a3", false],
    ]);
  });

  it("starts a new group after five minutes", () => {
    const rows = layoutFeed(
      [
        blockEntry(block({ id: "a1", createdAt: at("10:00") })),
        blockEntry(block({ id: "a2", createdAt: at("10:06") })),
        blockEntry(block({ id: "a3", createdAt: at("10:07") })),
      ],
      makeCtx(),
      now
    );
    expect(
      rows.map((r) => (r.kind === "entry" ? [r.entry.id, r.grouped] : r.kind))
    ).toEqual(["divider", ["a1", false], ["a2", false], ["a3", true]]);
  });

  it("draws a rule only where a new author group follows another post directly", () => {
    const rows = layoutFeed(
      [
        blockEntry(block({ id: "a1", createdAt: at("10:00") })),
        blockEntry(block({ id: "a2", createdAt: at("10:01") })),
        blockEntry(
          block({ id: "u1", authorKind: "user", createdAt: at("10:02") })
        ),
        blockEntry(block({ id: "a3", createdAt: at("10:03") })),
        blockEntry(block({ id: "a4", createdAt: at("10:00", "03") })),
        blockEntry(
          block({
            id: "u2",
            authorKind: "user",
            createdAt: at("10:01", "03"),
          })
        ),
      ],
      makeCtx(),
      now
    );
    expect(
      rows
        .filter((r) => r.kind === "entry")
        .map((r) => (r.kind === "entry" ? [r.entry.id, r.rule] : null))
    ).toEqual([
      // First post of the day: the day rule already separates it.
      ["a1", false],
      // Grouped under a1: no boundary at all.
      ["a2", false],
      // Author change straight after a post: hairline, each way.
      ["u1", true],
      ["a3", true],
      // Day rule again.
      ["a4", false],
      ["u2", true],
    ]);
  });

  it("groups a file block with the agent's posts but keeps a side conversation apart", () => {
    const rows = layoutFeed(
      [
        blockEntry(block({ id: "a1", createdAt: at("10:00") })),
        blockEntry(
          block({
            id: "md1",
            text: "",
            body: FILE_BODY,
            attachments: [
              fileAttachment({ fileId: 1, fileName: "x.png", sizeBytes: 1 }),
            ],
            createdAt: at("10:01"),
          })
        ),
        peerPost({
          id: "am1",
          from: AGENT_ID,
          to: "agt_2",
          text: "ping",
          at: at("10:02"),
        }),
        peerPost({
          id: "am2",
          from: "agt_2",
          to: AGENT_ID,
          text: "pong",
          at: at("10:03"),
        }),
      ],
      makeCtx(),
      now
    );
    expect(
      rows.map((r) => (r.kind === "entry" ? [r.entry.id, r.grouped] : r.kind))
    ).toEqual([
      "divider",
      ["a1", false],
      ["md1", true],
      // An agent-to-agent message is a side conversation: never grouped
      // under the agent's post to the user, and the reply starts a group
      // of its own.
      ["am1", false],
      ["am2", false],
    ]);
  });

  it("puts a labelled rule between days", () => {
    const rows = layoutFeed(
      [
        blockEntry(block({ id: "a1", createdAt: at("10:00", "01") })),
        blockEntry(block({ id: "a2", createdAt: at("10:00", "02") })),
        blockEntry(block({ id: "a3", createdAt: at("10:00", "03") })),
      ],
      makeCtx(),
      now
    );
    const dividers = rows.filter((r) => r.kind === "divider");
    expect(dividers).toHaveLength(3);
    expect(dividers.map((d) => d.kind === "divider" && d.label)).toEqual([
      expect.stringMatching(/September 1/),
      "Yesterday",
      "Today",
    ]);
    expect(rows[3]).toMatchObject({ kind: "entry", grouped: false });
  });
});

describe("latest message helpers", () => {
  it("finds the newest user and agent message ids", () => {
    const entries = [
      blockEntry(block({ id: "a1" })),
      blockEntry(block({ id: "u1", authorKind: "user" })),
      blockEntry(block({ id: "a2" })),
    ];
    expect(latestUserBlockId(entries)).toBe("u1");
    expect(latestAgentBlockId(entries)).toBe("a2");
    expect(latestUserBlockId([])).toBeNull();
  });
});

describe("latestOpenFreeformQuestion", () => {
  const freeform = (id: string, isAnswered = false) =>
    blockEntry(
      block({
        id,
        text: `Q ${id}`,
        body: questionBody([{ label: "A" }], {
          allowFreeform: true,
          state: isAnswered ? answered("A") : {},
        }),
      })
    );
  const fixed = (id: string) =>
    blockEntry(
      block({
        id,
        text: `Q ${id}`,
        body: questionBody([{ label: "A" }]),
      })
    );

  it("returns the newest unanswered question that allows a typed reply", () => {
    expect(
      latestOpenFreeformQuestion([freeform("q1"), freeform("q2")])?.id
    ).toBe("q2");
  });

  it("falls back to an older open question once the newest is answered", () => {
    expect(
      latestOpenFreeformQuestion([freeform("q1"), freeform("q2", true)])?.id
    ).toBe("q1");
  });

  it("looks past a canceled freeform question", () => {
    const canceled = freeform("q2");
    canceled.block.state = {
      cancellation: {
        by: { kind: "user" },
        at: "2026-09-22T12:00:00.000Z",
      },
    } as never;
    expect(latestOpenFreeformQuestion([freeform("q1"), canceled])?.id).toBe(
      "q1"
    );
  });

  it("returns nothing when the newest open question is option-only", () => {
    expect(
      latestOpenFreeformQuestion([freeform("q1"), fixed("q2")])
    ).toBeNull();
    expect(
      latestOpenFreeformQuestion([blockEntry(block({ id: "a1" }))])
    ).toBeNull();
  });

  it("looks past later replies to the open question", () => {
    expect(
      latestOpenFreeformQuestion([
        freeform("q1"),
        blockEntry(block({ id: "a2" })),
      ])?.id
    ).toBe("q1");
  });
});

describe("ChatFeed", () => {
  it("copies the raw text of chat and agent-to-agent messages", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    renderFeed([
      blockEntry(
        block({
          id: "u1",
          authorKind: "user",
          text: "User message",
          delivered: true,
        })
      ),
      blockEntry(block({ id: "a1", text: "Hello **there**" })),
      peerPost({
        id: "p1",
        from: "agt_2",
        to: AGENT_ID,
        text: "Peer message",
        at: "2026-09-02T10:01:00.000Z",
      }),
    ]);

    const copyButtons = screen.getAllByTestId("chat-copy-message");
    expect(copyButtons).toHaveLength(3);
    fireEvent.click(copyButtons[0]!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("User message"));

    fireEvent.click(copyButtons[1]!);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("Hello **there**")
    );
    expect(screen.getAllByLabelText("Message copied")).toHaveLength(2);

    fireEvent.click(copyButtons[2]!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Peer message"));
  });

  it("does not show a copy action for an attachment-only post", () => {
    renderFeed([
      blockEntry(
        block({
          id: "a1",
          text: "",
          attachments: [
            { type: "link", url: "https://example.com", title: "Example" },
          ],
        })
      ),
    ]);
    expect(screen.queryByTestId("chat-copy-message")).toBeNull();
  });

  it('renders a user post under a "You" header with delivery failure marker', () => {
    renderFeed([
      blockEntry(
        block({
          id: "u1",
          authorKind: "user",
          text: "Ship it",
          delivered: false,
        })
      ),
    ]);
    const post = screen.getByTestId("chat-message");
    expect(post.getAttribute("data-author")).toBe("user");
    expect(post.textContent).toContain("Ship it");
    expect(screen.getByTestId("chat-post-author").textContent).toBe("You");
    expect(screen.getByTestId("chat-avatar-user")).toBeTruthy();
    expect(screen.getByTestId("chat-delivery-failed")).toBeTruthy();
  });

  it("offers Send again on a post the agent never took, and says so while it goes", () => {
    const onRetryDelivery = vi.fn();
    const failed = blockEntry(
      block({
        id: "u1",
        authorKind: "user",
        text: "Ship it",
        delivered: false,
      })
    );
    renderFeed([failed], {}, { onRetryDelivery });
    fireEvent.click(screen.getByTestId("chat-delivery-retry"));
    expect(onRetryDelivery).toHaveBeenCalledWith("u1");

    cleanup();
    renderFeed([failed], {}, { onRetryDelivery, retrying: new Set(["u1"]) });
    const button = screen.getByTestId(
      "chat-delivery-retry"
    ) as HTMLButtonElement;
    expect(button.textContent).toBe("Sending…");
    expect(button.disabled).toBe(true);
  });

  it("names who a post to several agents is still waiting on", () => {
    const peers = {
      agt_2: {
        name: "reviewer",
        agentType: "claude",
        relation: "child" as const,
      },
      agt_3: { name: "scout", agentType: "claude", relation: "child" as const },
    };
    renderFeed(
      [
        blockEntry(
          block({
            id: "u1",
            authorKind: "user",
            text: "@reviewer @scout have a look",
            delivery: [
              { agentId: "agt_2", state: "delivered" },
              { agentId: "agt_3", state: "held" },
            ],
          })
        ),
      ],
      {},
      { peers }
    );
    expect(screen.getByTestId("chat-held-hint").textContent).toContain(
      "Queued for scout, until the turn ends"
    );
  });

  it("names only the agent that missed a post, and offers one Retry", () => {
    const peers = {
      agt_2: {
        name: "reviewer",
        agentType: "claude",
        relation: "child" as const,
      },
      agt_3: { name: "scout", agentType: "claude", relation: "child" as const },
    };
    const onRetryDelivery = vi.fn();
    renderFeed(
      [
        blockEntry(
          block({
            id: "u1",
            authorKind: "user",
            text: "@reviewer @scout have a look",
            delivered: false,
            delivery: [
              { agentId: "agt_2", state: "delivered" },
              { agentId: "agt_3", state: "failed" },
            ],
          })
        ),
      ],
      {},
      { peers, onRetryDelivery }
    );
    expect(screen.getByTestId("chat-delivery-failed").textContent).toContain(
      "Not delivered to scout"
    );
    fireEvent.click(screen.getByTestId("chat-delivery-retry"));
    expect(onRetryDelivery).toHaveBeenCalledWith("u1");
  });

  it("says nothing once every recipient has the post", () => {
    renderFeed([
      blockEntry(
        block({
          id: "u1",
          authorKind: "user",
          text: "done",
          delivered: true,
        })
      ),
    ]);
    expect(screen.queryByTestId("chat-delivery-failed")).toBeNull();
    expect(screen.queryByTestId("chat-held-hint")).toBeNull();
    expect(screen.queryByTestId("chat-delivery-pending")).toBeNull();
    expect(screen.queryByTestId("chat-steering-receipt")).toBeNull();
  });

  const steps = {
    worktree: (
      status: "done" | "failed" = "done",
      endedAt = "2026-09-02T10:00:04.000Z"
    ) => ({
      phase: "worktree",
      label: "Creating git worktree",
      startedAt: "2026-09-02T10:00:00.000Z",
      endedAt,
      status,
    }),
  };

  it.each(["running", "done"] as const)(
    "keeps child %s startup out of the launch strip",
    (status) => {
      renderFeed([
        blockEntry(
          launchBlock({
            toAgentId: "agt_child",
            launchState: {
              startup: {
                steps: [{ ...steps.worktree(), status }],
              },
            },
          })
        ),
      ]);
      const event = screen.getByTestId("chat-compact-launch");
      expect(event.textContent).toContain("Launched");
      expect(event.textContent).not.toContain("Launching");
      expect(screen.queryByTestId("chat-launch-startup")).toBeNull();
    }
  );

  it.each(["failed", "warning", "empty failure"])(
    "links child %s startup note to its existing thread",
    (state) => {
      const onOpenThread = vi.fn();
      renderFeed(
        [
          blockEntry(
            launchBlock({
              id: "child-launch",
              toAgentId: "agt_child",
              launchState: {
                startup: {
                  steps:
                    state === "empty failure"
                      ? []
                      : [
                          {
                            ...steps.worktree("failed"),
                            detail: "Git worktree diagnostic",
                          },
                        ],
                  ...(state === "warning"
                    ? { readyAt: "2026-09-02T10:00:10.000Z" }
                    : { failed: "Failed setup" }),
                },
              },
            })
          ),
        ],
        {},
        { onOpenThread }
      );
      const card = screen.getByTestId("chat-compact-launch");
      expect(within(card).queryByTestId("chat-launch-startup")).toBeNull();
      expect(card.textContent).not.toContain("Git worktree diagnostic");
      expect(card.textContent).not.toContain("Failed setup");
      const note = within(card).getByTestId("launch-startup-note");
      expect(note.textContent).toContain(
        state === "warning" ? "Started with warnings" : "Launch error"
      );
      fireEvent.click(note);
      expect(onOpenThread).toHaveBeenLastCalledWith("child-launch");
      fireEvent.click(within(card).getByTestId("launch-open-thread-mobile"));
      expect(onOpenThread).toHaveBeenLastCalledWith("child-launch");
    }
  );

  it.each(["running", "completed", "warning", "failed", "empty failure"])(
    "uses shared expandable root activity for %s startup",
    (state) => {
      const failed = state.includes("failure") || state === "failed";
      renderFeed([
        blockEntry(
          launchBlock({
            toAgentId: AGENT_ID,
            streamId: AGENT_ID,
            text: "Root briefing",
            launchState: {
              instructions: "Root instructions",
              startup: {
                steps:
                  state === "empty failure"
                    ? []
                    : [
                        {
                          ...steps.worktree(),
                          status:
                            state === "running"
                              ? "running"
                              : state === "warning" || failed
                                ? "failed"
                                : "done",
                          detail: "Workspace preparation detail",
                        },
                      ],
                ...(state === "completed" || state === "warning"
                  ? { readyAt: "2026-09-02T10:00:10.000Z" }
                  : {}),
                ...(failed ? { failed: "Persona preparation failed" } : {}),
              },
            },
          })
        ),
      ]);
      const root = screen.getByTestId("chat-launch-card");
      const progress = within(root).getByTestId("chat-launch-startup");
      const summary = within(progress).getByTestId("harness-activity-summary");
      expect(summary.getAttribute("aria-expanded")).toBe("false");
      expect(within(progress).queryByRole("list")).toBeNull();
      expect(summary.textContent).toContain(
        failed
          ? "failed"
          : state === "warning"
            ? "Started with warnings"
            : state === "completed"
              ? "Started"
              : "creating git worktree"
      );
      if (failed)
        expect(progress.textContent).toContain("Persona preparation failed");
      fireEvent.click(summary);
      expect(summary.getAttribute("aria-expanded")).toBe("true");
      expect(
        within(progress).getByRole("list", { name: "activity steps" })
      ).toBeTruthy();
      if (state !== "empty failure") {
        expect(
          within(progress).getByTestId("harness-step").textContent
        ).toContain("creating git worktree");
        if (state !== "running")
          expect(progress.textContent).toContain(
            "Workspace preparation detail"
          );
      }
      fireEvent.click(summary);
      expect(summary.getAttribute("aria-expanded")).toBe("false");
      expect(root.textContent).toContain("Root briefing");
      expect(root.textContent).toContain("Instructions");
    }
  );

  it("unfolds the full nonfatal startup diagnostic using shared step details", () => {
    const diagnostic = `npm install failed; continuing launch.\n${"Long diagnostic line with workspace and subprocess context. ".repeat(8)}\nError tail: missing package registry credentials.`;
    renderFeed([
      blockEntry(
        launchBlock({
          streamId: AGENT_ID,
          toAgentId: AGENT_ID,
          launchState: {
            startup: {
              readyAt: "2026-09-02T10:00:10.000Z",
              steps: [
                {
                  ...steps.worktree("failed"),
                  phase: "deps",
                  label: "Installing dependencies",
                  detail: diagnostic,
                },
              ],
            },
          },
        })
      ),
    ]);
    const progress = screen.getByTestId("chat-launch-startup");
    const summary = within(progress).getByTestId("harness-activity-summary");
    fireEvent.click(summary);
    const step = within(progress).getByRole("button", {
      name: "installing dependencies, failed",
    });
    expect(step.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(step);
    expect(step.getAttribute("aria-expanded")).toBe("true");
    expect(progress.querySelector("pre")?.textContent).toBe(diagnostic);
    fireEvent.click(summary);
    fireEvent.click(summary);
    expect(
      within(progress)
        .getByRole("button", { name: "installing dependencies, failed" })
        .getAttribute("aria-expanded")
    ).toBe("true");
    fireEvent.click(
      within(progress).getByRole("button", {
        name: "installing dependencies, failed",
      })
    );
    expect(progress.querySelector("pre")).toBeNull();
  });

  it("opens the launch thread and reveals prompt and instructions there", () => {
    const onOpenThread = vi.fn();
    const launch = blockEntry(
      launchBlock({
        id: "launch-details",
        toAgentId: "agt_child",
        launchedByAgentId: AGENT_ID,
        text: "Review the retry flow",
        launchState: { instructions: "Check recovery before approval" },
      })
    );
    renderFeed([launch], {}, { onOpenThread });
    fireEvent.click(screen.getByTestId("launch-open-thread"));
    expect(onOpenThread).toHaveBeenCalledWith("launch-details");
  });

  it("lets the user answer a failed parent request even when the parent is stopped", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "failed-request",
            toAgentId: AGENT_ID,
            delivered: false,
            author: { kind: "agent", agentId: "agt_2" },
            body: {
              kind: "question",
              data: { options: [{ label: "Yes" }], parentHandled: true },
              state: {},
            },
          })
        ),
      ],
      { answersDisabled: true },
      { peers: REVIEWER_PEER }
    );
    expect(
      screen.getByTestId("parent-request-delivery-failure").textContent
    ).toContain("Couldn’t deliver this request to builder");
    expect(
      screen.getByTestId("parent-request-delivery-failure").textContent
    ).toContain("answer it here");
    expect(
      screen.getByTestId("chat-question-option").hasAttribute("disabled")
    ).toBe(false);
  });

  it("offers only the answer retry when a parent settles an undelivered ask", () => {
    const retry = vi.fn();
    const reply = block({
      id: "answer-reply",
      toAgentId: "agt_2",
      delivered: false,
    });
    renderFeed(
      [
        blockEntry(
          block({
            id: "ask",
            toAgentId: AGENT_ID,
            delivered: false,
            author: { kind: "agent", agentId: "agt_2" },
            inputReply: reply,
            body: {
              kind: "question",
              data: { options: [{ label: "Yes" }], parentHandled: true },
              state: {
                answer: {
                  value: "Yes",
                  by: { kind: "agent", agentId: AGENT_ID },
                  at: "2026-09-02T10:00:00Z",
                  blockId: reply.id,
                },
              },
            },
          })
        ),
      ],
      {},
      { onRetryDelivery: retry, peers: REVIEWER_PEER }
    );
    expect(screen.getAllByTestId("chat-delivery-retry")).toHaveLength(1);
    // The parent answered it, so it is not presented as waiting on the user.
    expect(screen.queryByTestId("parent-request-delivery-failure")).toBeNull();
    fireEvent.click(screen.getByTestId("chat-delivery-retry"));
    expect(retry).toHaveBeenCalledWith(reply.id);
  });

  it("offers reactions on the agent's posts but not on its card", () => {
    renderFeed(
      [
        blockEntry(
          launchBlock({
            id: "l1",
            toAgentId: "agt_child",
            text: "Go",
            launchedByAgentId: AGENT_ID,
          })
        ),
        blockEntry(
          block({
            id: "a1",
            text: "On it.",
            createdAt: "2026-09-02T10:10:00.000Z",
          })
        ),
      ],
      {},
      { onToggleReaction: vi.fn() }
    );
    const card = screen.getByTestId("chat-compact-launch");
    const reply = screen.getByTestId("chat-message");
    expect(
      within(card).queryByRole("button", { name: "Message actions" })
    ).toBeNull();
    expect(
      within(reply).getByRole("button", { name: "Message actions" })
    ).toBeTruthy();
  });

  it("keeps attached review results visible without child chatter or attachments", () => {
    const review = reviewBlock({
      id: "rv1",
      text: "Child chatter",
      attachments: [
        { type: "link", url: "https://example.com/run", title: "The run" },
      ],
      summary: "Review result",
    });
    renderFeed([
      blockEntry(
        launchBlock({ id: "l1", toAgentId: "agt_2", blocks: [review] })
      ),
    ]);
    expect(screen.getByTestId("chat-review-block").textContent).toContain(
      "Review result"
    );
    expect(screen.queryByText("Child chatter")).toBeNull();
    expect(screen.queryByTestId("chat-attachment-link")).toBeNull();
  });

  it("never shows a launched agent's running step on its launch card", () => {
    renderFeed(
      [
        blockEntry(
          launchBlock({
            id: "l1",
            toAgentId: "agt_2",
            launchedByAgentId: AGENT_ID,
            text: "Review the change.",
          })
        ),
      ],
      {},
      { peers: REVIEWER_PEER },
      [
        {
          id: "agt_2",
          name: "Reviewer",
          type: "claude",
          status: "running",
          currentTurn: { blockId: "live-turn", threadId: null },
        } as Agent,
      ]
    );
    queryClient.setQueryData(
      ["agent-turn-label", "agt_2", "live-turn"],
      "post"
    );
    expect(screen.getByTestId("chat-compact-launch")).toBeTruthy();
    expect(screen.queryByTestId("agent-activity-agt_2")).toBeNull();
  });

  it("shows an attached review with its own thread opener", () => {
    const onOpenThread = vi.fn();
    const finding = findingBlock(
      "f1",
      { severity: "major", title: "Null deref", body: "Guard it." },
      { author: { kind: "agent", agentId: "agt_2" } }
    );
    const review = reviewBlock({
      id: "rv1",
      author: { kind: "agent", agentId: "agt_2" },
      toAgentId: AGENT_ID,
      threadId: "l1",
      replyTo: "l1",
      summary: "One thing to fix. Otherwise fine.",
      findings: [finding],
    });
    renderFeed(
      [
        blockEntry(
          launchBlock({
            id: "l1",
            toAgentId: "agt_2",
            launchedByAgentId: AGENT_ID,
            text: "Review the change.",
            blocks: [review],
          })
        ),
      ],
      {},
      { peers: REVIEWER_PEER, onOpenThread }
    );
    expect(screen.getAllByTestId("chat-compact-launch")).toHaveLength(1);
    expect(screen.queryAllByTestId("chat-message")).toHaveLength(0);
    const card = screen.getByTestId("chat-review-block");
    expect(card.getAttribute("data-compact")).toBe("true");
    expect(within(card).getByTestId("chat-review-status").textContent).toBe(
      "Changes requested"
    );
    expect(
      within(card).getByTestId("chat-review-summary-line").textContent
    ).toBe("One thing to fix.");
    // Compact in the stream: the findings wait for the drawer.
    expect(screen.queryByTestId("chat-review-finding")).toBeNull();
    fireEvent.click(within(card).getByTestId("chat-review-header"));
    expect(onOpenThread).toHaveBeenCalledWith("rv1");
  });

  it("names an archived agent's posts, and posts to it, from the page's names", () => {
    // The archived child is gone from the directory; only the page names it.
    renderFeed(
      [
        blockEntry(
          block({
            id: "c1",
            author: { kind: "agent", agentId: "agt_gone" },
            text: "Done; archiving myself.",
            createdAt: "2026-09-02T10:00:00.000Z",
          })
        ),
        peerPost({
          id: "p1",
          from: AGENT_ID,
          to: "agt_gone",
          text: "Thanks.",
          at: "2026-09-02T10:30:00.000Z",
        }),
      ],
      {},
      { peers: REVIEWER_PEER, names: { agt_gone: "helper" } }
    );
    const [childPost, sidePost] = screen.getAllByTestId("chat-message");
    expect(childPost!.textContent).toContain("helper");
    expect(childPost!.textContent).not.toMatch(/^Agent/);
    expect(sidePost!.textContent).toContain("helper");
  });

  it("prefers the live directory's name to the page's", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "c1",
            author: { kind: "agent", agentId: "agt_2" },
            text: "hi",
          })
        ),
      ],
      {},
      { peers: REVIEWER_PEER, names: { agt_2: "old name" } }
    );
    const post = screen.getByTestId("chat-message");
    expect(post.textContent).toContain("Reviewer");
    expect(post.textContent).not.toContain("old name");
  });

  it("uses the launched agent record for its engine, model and persona", () => {
    renderFeed(
      [
        blockEntry(
          launchBlock({
            id: "l1",
            toAgentId: "agt_2",
            launchedByAgentId: AGENT_ID,
            text: "Long internal briefing",
          })
        ),
      ],
      {},
      { peers: REVIEWER_PEER },
      [
        {
          id: "agt_2",
          name: "Reviewer",
          type: "codex",
          model: "gpt-6",
          persona: "architecture-review",
          status: "running",
        } as Agent,
      ]
    );
    const event = screen.getByTestId("chat-compact-launch");
    expect(event.textContent).toContain("Codex");
    expect(event.textContent).toContain("gpt-6");
    expect(event.textContent).toContain("architecture-review");
    expect(event.textContent).not.toContain("Long internal briefing");
    expect(event.querySelector("time")).not.toBeNull();
  });

  it("keeps a user-created child launch condensed using its stream", () => {
    renderFeed(
      [
        blockEntry(
          launchBlock({
            id: "child-launch",
            toAgentId: "agt_child",
            text: "Child briefing",
          })
        ),
      ],
      {},
      {},
      [
        {
          id: "agt_child",
          name: "Child",
          type: "codex",
          parentAgentId: AGENT_ID,
        } as Agent,
      ]
    );
    expect(screen.getByTestId("chat-compact-launch")).toBeTruthy();
    expect(screen.queryByTestId("chat-launch-card")).toBeNull();
    expect(screen.queryByText("Child briefing")).toBeNull();
  });

  it("keeps an agent-launched top-level launch full even without its agent record", () => {
    renderFeed(
      [
        blockEntry(
          launchBlock({
            id: "independent-launch",
            streamId: AGENT_ID,
            toAgentId: AGENT_ID,
            launchedByAgentId: "agt_launcher",
            text: "Independent builder briefing",
            launchState: { instructions: "Independent builder instructions" },
            attachments: [
              {
                type: "code",
                code: "Independent attachment",
                language: "text",
              },
            ],
          })
        ),
      ],
      {},
      { names: { agt_launcher: "Launcher" } }
    );
    const card = screen.getByTestId("chat-launch-card");
    expect(card.textContent).toContain("Independent builder briefing");
    expect(card.textContent).toContain("Independent attachment");
    expect(card.textContent).toContain("Independent builder instructions");
    expect(card.textContent).toContain("Launched by Launcher");
    expect(screen.queryByTestId("chat-compact-launch")).toBeNull();
  });

  it("opens replies on the root launch from its thread line", () => {
    const onOpenThread = vi.fn();
    renderFeed(
      [
        blockEntry(
          launchBlock({
            id: "root-launch-replies",
            streamId: AGENT_ID,
            toAgentId: AGENT_ID,
            text: "Root briefing",
            replyCount: 1,
          })
        ),
      ],
      {},
      { onOpenThread }
    );
    fireEvent.click(screen.getByTestId("chat-thread-line"));
    expect(onOpenThread).toHaveBeenCalledWith("root-launch-replies");
  });

  it("keeps the root launch briefing, instructions and attachments in the stream", () => {
    renderFeed([
      blockEntry(
        launchBlock({
          id: "l0",
          toAgentId: AGENT_ID,
          text: "Build the widget",
          launchState: { instructions: "Follow the project rules" },
          attachments: [
            { type: "code", code: "launch context", language: "text" },
          ],
        })
      ),
      blockEntry(
        block({
          id: "follow",
          authorKind: "user",
          text: "Also add tests",
          delivered: true,
        })
      ),
    ]);
    const card = screen.getByTestId("chat-launch-card");
    expect(card.textContent).toContain("Build the widget");
    expect(card.textContent).toContain("launch context");
    const instructions = within(card).getByText("Instructions");
    fireEvent.click(instructions);
    expect(instructions.closest("details")?.open).toBe(true);
    expect(card.textContent).toContain("Follow the project rules");
    fireEvent.click(instructions);
    expect(instructions.closest("details")?.open).toBe(false);
    expect(screen.getByTestId("chat-message").textContent).toContain(
      "Also add tests"
    );
    expect(screen.queryByTestId("chat-compact-launch")).toBeNull();
  });

  it("offers no Retry when the feed has no way to send again", () => {
    renderFeed([
      blockEntry(
        block({
          id: "u1",
          authorKind: "user",
          text: "Ship it",
          delivered: false,
        })
      ),
    ]);
    expect(screen.queryByTestId("chat-delivery-retry")).toBeNull();
  });

  it("collapses consecutive posts by one author under a single header", () => {
    renderFeed([
      blockEntry(block({ id: "a1", text: "first" })),
      blockEntry(
        block({
          id: "a2",
          text: "second",
          createdAt: "2026-09-02T10:02:00.000Z",
        })
      ),
      blockEntry(
        block({
          id: "u1",
          authorKind: "user",
          text: "reply",
          createdAt: "2026-09-02T10:03:00.000Z",
        })
      ),
    ]);
    const posts = screen.getAllByTestId("chat-message");
    expect(posts.map((p) => p.getAttribute("data-grouped"))).toEqual([
      null,
      "true",
      null,
    ]);
    const authors = screen.getAllByTestId("chat-post-author");
    expect(authors.map((a) => a.textContent)).toEqual(["builder", "You"]);
    expect(screen.getAllByTestId("chat-gutter-time")).toHaveLength(1);
    expect(screen.getByTestId("chat-day-divider")).toBeTruthy();
  });

  it("keeps delivered user follow-ups grouped without repeating author headers", () => {
    renderFeed(
      [0, 1, 2].map((i) =>
        blockEntry(
          block({
            id: `user-${i}`,
            authorKind: "user",
            text: `follow-up ${i}`,
            createdAt: `2026-09-02T10:00:${i}0.000Z`,
            delivered: true,
            delivery: [
              {
                agentId: AGENT_ID,
                state: "delivered",
                receipt: { pickedUpAt: "2026-09-02T10:01:00.000Z" },
              },
            ],
          })
        )
      )
    );
    expect(
      screen
        .getAllByTestId("chat-message")
        .map((row) => row.getAttribute("data-grouped"))
    ).toEqual([null, "true", "true"]);
    expect(
      screen
        .getAllByTestId("chat-post-author")
        .map((author) => author.textContent)
    ).toEqual(["You"]);
    expect(screen.getAllByTestId("chat-grouped-receipt-header")).toHaveLength(
      2
    );
    expect(screen.getAllByTestId("chat-delivery-slot")).toHaveLength(3);
    expect(screen.queryByTestId("chat-receipt-received")).toBeNull();
  });

  it("shows a peer's own icon, its engine and model, and how it stands to this agent", () => {
    const peers = peerDirectory(AGENT_ID, [
      {
        id: AGENT_ID,
        name: "builder",
        type: "claude",
        parentAgentId: "agt_root",
      },
      {
        id: "agt_kid",
        name: "kid",
        type: "codex",
        model: "gpt-5-codex",
        parentAgentId: AGENT_ID,
      },
      { id: "agt_root", name: "root", type: "claude", parentAgentId: null },
      {
        id: "agt_sib",
        name: "sib",
        type: "codex",
        parentAgentId: "agt_root",
      },
      { id: "agt_far", name: "far", type: "opencode", parentAgentId: null },
    ]);
    expect(peers[AGENT_ID]).toBeUndefined();
    const from = (id: string, senderAgentId: string, minute: string) =>
      peerPost({
        id,
        from: senderAgentId,
        to: AGENT_ID,
        text: `from ${senderAgentId}`,
        at: `2026-09-02T10:${minute}:00.000Z`,
      });
    renderFeed(
      [
        from("p1", "agt_kid", "00"),
        from("p2", "agt_root", "10"),
        from("p3", "agt_sib", "20"),
        from("p4", "agt_far", "30"),
        from("p5", "agt_gone", "40"),
      ],
      {},
      {
        peers,
        // The catalog names the model; the chip shows the name, keeps the id.
        modelLabel: (type, model) =>
          type === "codex" && model === "gpt-5-codex" ? "GPT-5 Codex" : model,
      }
    );
    const posts = sidePosts();
    // Under the name: the engine, the model when known, and the relation
    // when there is one to state.
    expect(
      posts.map(
        (post) =>
          post.querySelector('[data-testid="agent-relation-badge"]')
            ?.textContent ?? null
      )
    ).toEqual(["child agent", "parent", "sibling", null, null]);
    expect(
      posts.map(
        (post) =>
          post.querySelector('[data-testid="chat-author-engine"]')
            ?.textContent ?? null
      )
    ).toEqual(["Codex", "Claude", "Codex", "OpenCode", null]);
    const modelChip = posts[0]!.querySelector(
      '[data-testid="chat-author-model"]'
    );
    expect(modelChip?.textContent).toBe("GPT-5 Codex");
    expect(modelChip?.getAttribute("title")).toBe("gpt-5-codex");
    expect(
      posts[1]!.querySelector('[data-testid="chat-author-model"]')
    ).toBeNull();
    // Each agent in the tree wears its seat number (the root is 1, then
    // creation order); an agent outside the tree or gone from the list
    // wears a plain face.
    expect(
      posts.map((post) =>
        post
          .querySelector('[data-testid="chat-avatar-agent"]')
          ?.getAttribute("aria-label")
      )
    ).toEqual([
      "kid, agent 3",
      "root, agent 1",
      "sib, agent 4",
      "far, agent",
      "Agent, agent",
    ]);
    // Still a peer post: muted side-conversation treatment, the sender's
    // name as the agents list knows it.
    expect(posts[0]!.className).toContain(POST_TINT.peer);
    expect(
      posts[0]!.querySelector('[data-testid="chat-post-author"]')?.textContent
    ).toBe("kid");
  });

  it("falls back to a plain agent for a peer before the agent list has loaded", () => {
    renderFeed([
      peerPost({
        id: "p1",
        from: "agt_2",
        to: AGENT_ID,
        text: "hi",
        at: "2026-09-02T10:00:00.000Z",
      }),
    ]);
    const post = sidePosts()[0]!;
    expect(
      post
        .querySelector('[data-testid="chat-avatar-agent"]')
        ?.getAttribute("aria-label")
    ).toBe("Agent, agent");
    // This agent's own outgoing posts carry no badge.
  });

  it("gives the agent's own outgoing message its icon and no relation badge", () => {
    renderFeed(
      [
        peerPost({
          id: "o1",
          from: AGENT_ID,
          to: "agt_2",
          text: "ping",
          at: "2026-09-02T10:00:00.000Z",
        }),
      ],
      {},
      { peers: REVIEWER_PEER }
    );
    const post = sidePosts()[0]!;
    expect(
      post.querySelector('[data-testid="agent-relation-badge"]')
    ).toBeNull();
    expect(
      post.querySelector('[data-testid="chat-avatar-agent"]')
    ).not.toBeNull();
    expect(
      post
        .querySelector("[data-testid='chat-side-header']")
        ?.getAttribute("aria-label")
    ).toBe("builder → Reviewer");
  });

  it("renders a launch even when its agent record is unavailable", () => {
    renderFeed([
      blockEntry(
        launchBlock({
          id: "launch",
          streamId: AGENT_ID,
          toAgentId: "agt_gone",
          text: "Missing child briefing",
        })
      ),
    ]);
    const event = screen.getByTestId("chat-compact-launch");
    expect(event.textContent).toContain("Launched");
    expect(event.querySelector("time")).not.toBeNull();
    expect(event.textContent).not.toContain("undefined");
    expect(screen.queryByTestId("chat-launch-card")).toBeNull();
    expect(screen.queryByTestId("launch-briefing")).toBeNull();
  });

  it("tints You and peer posts, leaves the agent's plain, and marks group boundaries", () => {
    renderFeed([
      blockEntry(block({ id: "a1", text: "agent one" })),
      blockEntry(
        block({
          id: "u1",
          authorKind: "user",
          text: "user one",
          createdAt: "2026-09-02T10:01:00.000Z",
        })
      ),
      blockEntry(
        block({
          id: "u2",
          authorKind: "user",
          text: "user two",
          createdAt: "2026-09-02T10:02:00.000Z",
        })
      ),
      peerPost({
        id: "am1",
        from: "agt_2",
        to: AGENT_ID,
        text: "peer",
        at: "2026-09-02T10:03:00.000Z",
      }),
    ]);
    const [agentPost, userOne, userTwo] = screen.getAllByTestId("chat-message");
    const peer = sidePosts()[0]!;

    expect(agentPost!.getAttribute("data-author-kind")).toBe("agent");
    expect(agentPost!.className).not.toMatch(/bg-primary|bg-violet/);
    expect(agentPost!.getAttribute("data-group-start")).toBe("true");
    // First post after the day rule: no hairline.
    expect(agentPost!.getAttribute("data-rule")).toBeNull();

    expect(userOne!.getAttribute("data-author-kind")).toBe("user");
    expect(userOne!.className).toContain(POST_TINT.user);
    // No accent bar: it competed with the sidebar's connected-agent border.
    expect(userOne!.className).not.toContain("before:w-0.5");
    expect(userOne!.getAttribute("data-group-start")).toBe("true");
    expect(userOne!.getAttribute("data-rule")).toBe("true");
    expect(userOne!.className).toContain("border-t");
    // A grouped row keeps the tint (one block) but no boundary of its own.
    expect(userTwo!.className).toContain(POST_TINT.user);
    expect(userTwo!.getAttribute("data-group-start")).toBeNull();
    expect(userTwo!.getAttribute("data-rule")).toBeNull();
    expect(userTwo!.className).not.toContain("border-t");

    expect(peer.getAttribute("data-author-kind")).toBe("peer");
    expect(peer.className).toContain(POST_TINT.peer);
    expect(peer.getAttribute("data-rule")).toBe("true");

    // Bodies and rows both use the available pane width.
    const body = agentPost!.querySelector(
      ".min-w-0.text-body-md.text-foreground.max-w-full"
    );
    expect(body?.textContent).toContain("agent one");
    // The copy action floats over the corner; it must not reserve a strip down
    // the full height of the message body.
    expect(body?.parentElement?.className).not.toContain("pr-7");
    const action = agentPost!.querySelector("[data-testid='chat-post-action']");
    expect(action?.className).toContain("float-right");
    expect(action?.className).toContain("max-sm:-mr-2");
    expect(action?.className).toContain("max-sm:-mt-2");
  });

  it.each([
    ["codex", "Codex"],
    ["opencode", "OpenCode"],
  ] as const)(
    "gives a %s agent a bot avatar and engine badge",
    (agentType, label) => {
      renderFeed([blockEntry(block({ id: "a1" }))], {}, { agentType });
      const post = screen.getByTestId("chat-message");
      expect(
        post.querySelector("[data-testid='chat-avatar-agent']")
      ).toBeTruthy();
      expect(
        post.querySelector("[data-testid='chat-author-engine']")?.textContent
      ).toBe(label);
    }
  );

  it("shows a sending hint while delivery is pending, and nothing once delivered", async () => {
    vi.useFakeTimers();
    renderFeed([
      blockEntry(
        block({ id: "u1", authorKind: "user", text: "one", delivered: null })
      ),
      blockEntry(
        block({ id: "u2", authorKind: "user", text: "two", delivered: true })
      ),
    ]);
    // A send in transit must not flash queue controls and resize the row.
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    const pending = screen.getAllByTestId("chat-delivery-pending");
    expect(pending).toHaveLength(1);
    expect(
      pending[0]!.closest("[data-block-id]")?.getAttribute("data-block-id")
    ).toBe("u1");
    expect(screen.queryByTestId("chat-delivery-failed")).toBeNull();
  });

  it("shows the hold hint instead of the sending hint on a held message", () => {
    renderFeed([
      blockEntry(
        block({
          id: "u1",
          authorKind: "user",
          text: "one",
          delivered: null,
          delivery: [{ agentId: "agt_1", state: "held" }],
        })
      ),
    ]);
    expect(screen.getByTestId("chat-held-hint").textContent).toContain(
      "Queued until the turn ends"
    );
    expect(screen.queryByTestId("chat-delivery-pending")).toBeNull();
  });

  it("keeps a held interrupt waiting for stop without offering Send now", () => {
    renderFeed([
      blockEntry(
        block({
          id: "urgent",
          authorKind: "user",
          text: "Urgent",
          threadId: null,
          body: { kind: "text", data: { delivery: "interrupt" }, state: null },
          delivered: null,
          delivery: [{ agentId: "agt_1", state: "held" }],
        })
      ),
    ]);
    expect(screen.getByTestId("chat-held-hint").textContent).toBe(
      "Stop requested"
    );
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("shows the hold hint on the queued message only", () => {
    renderFeed([
      blockEntry(block({ id: "u1", authorKind: "user", text: "one" })),
      blockEntry(
        block({
          id: "u2",
          authorKind: "user",
          text: "two",
          delivery: [{ agentId: "agt_1", state: "held" }],
        })
      ),
    ]);
    const hints = screen.getAllByTestId("chat-held-hint");
    expect(hints).toHaveLength(1);
    expect(
      hints[0]!.closest("[data-block-id]")?.getAttribute("data-block-id")
    ).toBe("u2");
  });

  it("renders agent markdown replies", () => {
    renderFeed([blockEntry(block({ id: "a1", text: "Hello **there**" }))]);
    const post = screen.getByTestId("chat-message");
    expect(post.getAttribute("data-author")).toBe("agent");
    expect(post.getAttribute("data-kind")).toBe("text");
    expect(post.querySelector("strong")?.textContent).toBe("there");
    expect(screen.getByTestId("chat-post-author").textContent).toBe("builder");
  });

  it("renders every agent text block the same way: no summary or update treatment", () => {
    renderFeed([
      blockEntry(block({ id: "a1", text: "Done: 3 files" })),
      blockEntry(
        block({
          id: "a2",
          text: "Still going",
          createdAt: "2026-09-02T10:20:00.000Z",
        })
      ),
    ]);
    const [first, second] = screen.getAllByTestId("chat-message");
    expect(first!.querySelector("[data-testid='chat-summary']")).toBeNull();
    expect(first!.textContent).not.toContain("Summary");
    expect(first!.textContent).toContain("Done: 3 files");
    expect(second!.getAttribute("data-kind")).toBe("text");
    expect(second!.textContent).toContain("Still going");
  });

  it("keeps archived recovery asks disabled", () => {
    const { onAnswer } = renderFeed(
      [
        blockEntry(
          block({
            id: "archived-ask",
            author: { kind: "agent", agentId: "child" },
            toAgentId: AGENT_ID,
            delivered: false,
            text: "Failed parent ask",
            body: {
              kind: "question",
              data: { options: [{ label: "Yes" }], parentHandled: true },
              state: {},
            },
          })
        ),
      ],
      { answersDisabled: true },
      { readOnly: true }
    );
    const option = screen.getByRole("button", { name: "Yes" });
    expect(option.hasAttribute("disabled")).toBe(true);
    fireEvent.click(option);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("renders an unanswered question with clickable options", () => {
    const { onAnswer } = renderFeed([
      blockEntry(
        block({
          id: "q1",
          text: "Which one?",
          body: questionBody(
            [{ label: "Alpha", value: "a" }, { label: "Beta" }],
            { allowFreeform: true }
          ),
        })
      ),
    ]);
    expect(screen.getByTestId("chat-needs-reply")).toBeTruthy();
    expect(screen.getByTestId("chat-question-write")).toBeTruthy();
    const options = screen.getAllByTestId("chat-question-option");
    expect(options).toHaveLength(2);
    expect(options.every((o) => !(o as HTMLButtonElement).disabled)).toBe(true);

    fireEvent.click(options[1]!);
    expect(onAnswer).toHaveBeenCalledWith("q1", { label: "Beta" }, undefined);
  });

  it("cancels an open user-addressed ask through the block state route", async () => {
    const onSetBlockState = vi.fn();
    renderFeed(
      [
        blockEntry(
          block({
            id: "q1",
            text: "Still need this?",
            body: questionBody([{ label: "Yes" }]),
          })
        ),
      ],
      { answersDisabled: true },
      { onSetBlockState }
    );
    const cancel = await screen.findByTestId("chat-ask-cancel");
    expect(
      (screen.getByTestId("chat-question-option") as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.click(cancel);
    expect(onSetBlockState).toHaveBeenCalledWith("q1", {
      cancellation: true,
    });
  });

  it("does not offer a user cancel action on an agent-addressed ask", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "q1",
            toAgentId: "agt_2",
            text: "Reviewer choice?",
            body: questionBody([{ label: "Yes" }]),
          })
        ),
      ],
      {},
      { onSetBlockState: vi.fn() }
    );
    expect(screen.queryByTestId("chat-ask-cancel")).toBeNull();
  });

  it("marks the chosen option and disables the rest once answered", () => {
    const { onAnswer } = renderFeed([
      blockEntry(
        block({
          id: "q1",
          text: "Which one?",
          body: questionBody(
            [{ label: "Alpha", value: "a" }, { label: "Beta" }],
            { allowFreeform: true, state: answered("a", "Alpha", "u9") }
          ),
        })
      ),
    ]);
    expect(screen.queryByTestId("chat-needs-reply")).toBeNull();
    expect(screen.queryByText("Or type a reply below.")).toBeNull();
    expect(screen.getByTestId("chat-question-options").textContent).toContain(
      "Answered"
    );
    expect(screen.queryAllByTestId("chat-question-option")).toHaveLength(0);
    expect(screen.getByTestId("chat-question-answer").textContent).toContain(
      "Alpha"
    );
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("locks options and hides the freeform hint while answers are unavailable", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "q1",
            text: "?",
            body: questionBody([{ label: "Yes" }], { allowFreeform: true }),
          })
        ),
      ],
      { answersDisabled: true }
    );
    const [option] = screen.getAllByTestId("chat-question-option");
    expect((option as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText("Or type a reply below.")).toBeNull();
    expect(screen.getByTestId("chat-needs-reply")).toBeTruthy();
  });

  it("disables options while an answer is in flight", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "q1",
            text: "?",
            body: questionBody([{ label: "Yes" }]),
          })
        ),
      ],
      { answeringBlockId: "q1" }
    );
    const [option] = screen.getAllByTestId("chat-question-option");
    expect((option as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps captions with each image and independent across posts using the same file", () => {
    const image = (id: number, caption?: string) =>
      fileAttachment({
        fileId: id,
        fileName: `image-${id}.png`,
        sizeBytes: 12,
        mimeType: "image/png",
        caption,
      });
    const { onOpenFile } = renderFeed([
      blockEntry(
        block({
          id: "gallery",
          text: "**Body**",
          attachments: [
            image(1, "First image"),
            image(2, "Second image"),
            image(3),
          ],
        })
      ),
      blockEntry(
        block({
          id: "single",
          attachments: [image(1, "Same file, new caption")],
        })
      ),
    ]);
    expect(
      screen
        .getAllByTestId("chat-attachment-caption")
        .map((el) => el.textContent)
    ).toEqual(["First image", "Second image", "Same file, new caption"]);
    expect(screen.getByText("Body")).toBeTruthy();
    const tiles = screen.getAllByTestId("chat-attachment-gallery-tile");
    expect(tiles[0].closest("figure")?.textContent).toContain("First image");
    expect(tiles[1].closest("figure")?.textContent).toContain("Second image");
    expect(tiles[2].getAttribute("aria-label")).toContain("image-3.png");
    fireEvent.click(tiles[1]);
    expect(onOpenFile).toHaveBeenLastCalledWith(2, [1, 2, 3], {
      captions: ["First image", "Second image", ""],
      index: 1,
    });
    fireEvent.click(
      screen.getByTestId("chat-attachment-image").querySelector("button")!
    );
    expect(onOpenFile).toHaveBeenLastCalledWith(1, undefined, {
      captions: ["Same file, new caption"],
      index: 0,
    });
    expect(screen.getByAltText("Same file, new caption")).toBeTruthy();
  });

  it("opens repeated files by attachment occurrence", () => {
    const image = (caption: string) =>
      fileAttachment({
        fileId: 1,
        fileName: "same.png",
        sizeBytes: 12,
        mimeType: "image/png",
        caption,
      });
    const { onOpenFile } = renderFeed([
      blockEntry(
        block({
          id: "repeated",
          attachments: [image("Overview"), image("Detail")],
        })
      ),
    ]);
    const tiles = screen.getAllByTestId("chat-attachment-gallery-tile");
    fireEvent.click(tiles[0]);
    expect(onOpenFile).toHaveBeenLastCalledWith(1, [1, 1], {
      captions: ["Overview", "Detail"],
      index: 0,
    });
    fireEvent.click(tiles[1]);
    expect(onOpenFile).toHaveBeenLastCalledWith(1, [1, 1], {
      captions: ["Overview", "Detail"],
      index: 1,
    });
  });

  it("renders a file attachment by its media, not by its name", () => {
    renderFeed([
      blockEntry(
        block({
          id: "a0",
          attachments: [
            fileAttachment({
              fileId: 9,
              fileName: "clipboard-image",
              sizeBytes: 512,
              mimeType: "image/png",
            }),
            // A name that looks like an image is still whatever the server
            // says it is.
            fileAttachment({
              fileId: 10,
              fileName: "archive.png",
              sizeBytes: 512,
              media: "file",
            }),
          ],
        })
      ),
    ]);
    const image = screen.getByTestId("chat-attachment-image");
    expect(image.querySelector("img")?.getAttribute("src")).toBe(
      `/api/v1/agents/${AGENT_ID}/files/clipboard-image`
    );
    expect(image.querySelector("button")).not.toBeNull();
    expect(screen.getByTestId("chat-attachment-file").textContent).toContain(
      "archive.png"
    );
  });

  it("lays a post's images out as one gallery, capped at six tiles", () => {
    const image = (fileId: number) =>
      fileAttachment({
        fileId,
        fileName: `shot-${fileId}-2026-09-23-04-37-57-498.png`,
        sizeBytes: 512,
        mimeType: "image/png",
      });
    const { onOpenFile } = renderFeed([
      blockEntry(
        block({
          id: "shots",
          attachments: [
            image(1),
            fileAttachment({
              fileId: 99,
              fileName: "notes.md",
              sizeBytes: 64,
            }),
            ...[2, 3, 4, 5, 6, 7, 8].map(image),
          ],
        })
      ),
    ]);
    expect(screen.queryByTestId("chat-attachment-image")).toBeNull();
    const tiles = screen.getAllByTestId("chat-attachment-gallery-tile");
    // Eight images: five tiles, then a sixth that stands for itself and the rest.
    expect(tiles).toHaveLength(6);
    expect(tiles[5]!.textContent).toBe("+3");
    // Named for people: no stored timestamp, and the image itself is decorative.
    expect(tiles[0]!.getAttribute("aria-label")).toBe("shot-1.png (512 B)");
    expect(tiles[0]!.querySelector("img")?.getAttribute("alt")).toBe("");
    fireEvent.click(tiles[5]!);
    expect(onOpenFile).toHaveBeenCalledWith(6, [1, 2, 3, 4, 5, 6, 7, 8], {
      captions: Array(8).fill(""),
      index: 5,
    });
    // The gallery sits where the first image was; the file keeps its card.
    const gallery = screen.getByTestId("chat-attachment-gallery");
    const file = screen.getByTestId("chat-attachment-file");
    expect(
      gallery.compareDocumentPosition(file) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("renders an SVG file block as an image preview", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "kid-shot",
            author: { kind: "agent", agentId: "agt_2" },
            attachments: [
              {
                type: "file",
                fileId: 11,
                fileName: "art.svg",
                sizeBytes: 512,
                mimeType: "image/svg+xml",
                media: "image",
                ownerAgentId: "agt_2",
              },
            ],
          })
        ),
      ],
      {},
      { peers: REVIEWER_PEER }
    );
    expect(screen.queryByTestId("chat-attachment-file")).toBeNull();
    const image = screen.getByTestId("chat-attachment-image");
    expect(image.querySelector("img")?.getAttribute("src")).toBe(
      "/api/v1/agents/agt_2/files/art.svg"
    );
  });

  it("serves another agent's image from the agent that owns it, not the page's agent", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "kid-shot",
            author: { kind: "agent", agentId: "agt_2" },
            attachments: [
              {
                type: "file",
                fileId: 11,
                fileName: "kid.png",
                sizeBytes: 512,
                mimeType: "image/png",
                media: "image",
                ownerAgentId: "agt_2",
              },
            ],
          })
        ),
      ],
      {},
      { peers: REVIEWER_PEER }
    );
    const image = screen.getByTestId("chat-attachment-image");
    expect(image.querySelector("img")?.getAttribute("src")).toBe(
      "/api/v1/agents/agt_2/files/kid.png"
    );
  });

  it("finds the owner of an attachment stored without one from its post", () => {
    renderFeed(
      [
        // An agent's post holds its own files.
        blockEntry(
          block({
            id: "old-kid",
            author: { kind: "agent", agentId: "agt_2" },
            attachments: [
              fileAttachment({
                fileId: 12,
                fileName: "old-kid.png",
                sizeBytes: 512,
              }),
            ],
          })
        ),
        // A person's post holds the files of the agent it was sent to.
        blockEntry(
          block({
            id: "old-user",
            authorKind: "user",
            toAgentId: "agt_2",
            createdAt: "2026-09-02T10:01:00.000Z",
            attachments: [
              fileAttachment({
                fileId: 13,
                fileName: "old-user.png",
                sizeBytes: 512,
              }),
            ],
          })
        ),
      ],
      {},
      { peers: REVIEWER_PEER }
    );
    const sources = screen
      .getAllByTestId("chat-attachment-image")
      .map((image) => image.querySelector("img")?.getAttribute("src"));
    expect(sources).toEqual([
      "/api/v1/agents/agt_2/files/old-kid.png",
      "/api/v1/agents/agt_2/files/old-user.png",
    ]);
  });

  it("renders every attachment type", () => {
    const { onOpenFile } = renderFeed([
      blockEntry(
        block({
          id: "a1",
          attachments: [
            fileAttachment({
              fileId: 7,
              fileName: "shot.png",
              sizeBytes: 2048,
            }),
            fileAttachment({
              fileId: 8,
              fileName: "notes.md",
              sizeBytes: 100,
            }),
            { type: "link", url: "https://example.com/x", title: "Example" },
            { type: "pr", url: "https://github.com/o/r/pull/1" },
            {
              type: "preview",
              previewId: "prv_fixture0001",
              port: 3000,
              path: "/",
              runnerLabel: null,
              openUrl: "/api/v1/previews/prv_fixture0001/open",
              url: "http://192.168.1.2:4321",
              title: "Web preview",
            },
            {
              type: "code",
              code: "const a = 1;",
              language: "ts",
              path: "a.ts",
            },
          ],
        })
      ),
    ]);

    const image = screen.getByTestId("chat-attachment-image");
    expect(image.querySelector("img")?.getAttribute("src")).toBe(
      `/api/v1/agents/${AGENT_ID}/files/shot.png`
    );
    fireEvent.click(image.querySelector("button")!);
    expect(onOpenFile).toHaveBeenCalledWith(7, undefined, {
      captions: [""],
      index: 0,
    });

    expect(screen.getByTestId("chat-attachment-file").textContent).toContain(
      "notes.md"
    );
    const link = screen.getByTestId("chat-attachment-link");
    expect(link.querySelector("a")?.getAttribute("href")).toBe(
      "https://example.com/x"
    );
    expect(link.textContent).toContain("Example");
    expect(link.textContent).toContain("example.com");
    const pr = screen.getByTestId("chat-attachment-pr");
    expect(pr.querySelector("a")?.getAttribute("href")).toBe(
      "https://github.com/o/r/pull/1"
    );
    expect(pr.textContent).toContain("https://github.com/o/r/pull/1");
    expect(
      screen
        .getByRole("link", { name: /PR.*github.com\/o\/r\/pull\/1/ })
        .getAttribute("target")
    ).toBe("_blank");
    const preview = within(
      screen.getByRole("group", { name: "Web preview" })
    ).getByRole("link", { name: "Open site in a new tab · Web preview" });
    // The stable Dispatch route, never the stored legacy URL.
    expect(preview.getAttribute("href")).toBe(
      "/api/v1/previews/prv_fixture0001/open"
    );
    expect(preview.getAttribute("rel")).toBe("noopener noreferrer");
    expect(preview.getAttribute("tabindex")).not.toBe("-1");
    expect(screen.getByTestId("chat-attachment-code").textContent).toContain(
      "const a = 1;"
    );
    expect(screen.getByTestId("chat-attachment-code").textContent).toContain(
      "a.ts"
    );
  });

  it("mutes a closed preview card and renders a legacy URL-only preview as a link", () => {
    renderFeed([
      blockEntry(
        block({
          id: "a1",
          attachments: [
            {
              type: "preview",
              previewId: "prv_fixture0002",
              port: 3000,
              path: "/",
              runnerLabel: null,
              openUrl: "/api/v1/previews/prv_fixture0002/open",
              url: "/api/v1/previews/prv_fixture0002/open",
              title: "Old preview",
              status: "closed",
            },
            {
              type: "preview",
              url: "https://staging.example.test/",
              title: "Staging",
            } as never,
          ],
        })
      ),
    ]);
    const closed = screen.getByRole("group", { name: "Old preview" });
    expect(closed.getAttribute("data-preview-status")).toBe("closed");
    expect(closed.textContent).toContain("Closed");
    expect(closed.querySelectorAll("a, button")).toHaveLength(0);
    const legacy = screen.getByTestId("chat-attachment-link");
    expect(legacy.querySelector("a")?.getAttribute("href")).toBe(
      "https://staging.example.test/"
    );
    expect(screen.queryByRole("group", { name: "Staging" })).toBeNull();
  });

  it("renders cross-agent messages as posts by the other agent, or by this one addressed to it", () => {
    renderFeed(
      [
        peerPost({
          id: "am1",
          from: "agt_2",
          to: AGENT_ID,
          text: "LGTM",
          at: "2026-09-02T10:00:00.000Z",
        }),
        peerPost({
          id: "am2",
          from: AGENT_ID,
          to: "agt_2",
          text: "Thanks",
          delivered: false,
          at: "2026-09-02T10:00:01.000Z",
        }),
      ],
      {},
      { peers: REVIEWER_PEER }
    );
    const [incoming, outgoing] = sidePosts();
    expect(
      incoming!.querySelector("[data-testid='chat-post-author']")?.textContent
    ).toBe("Reviewer");
    expect(incoming!.textContent).toContain("LGTM");
    expect(
      outgoing!.querySelector("[data-testid='chat-post-author']")?.textContent
    ).toBe("builder");
    expect(
      outgoing!
        .querySelector("[data-testid='chat-side-header']")
        ?.getAttribute("aria-label")
    ).toBe("builder → Reviewer");
    expect(outgoing!.textContent).toContain("Not delivered");
  });

  it("sets agent-to-agent messages apart as a side conversation", async () => {
    vi.useFakeTimers();
    const side = (
      id: string,
      direction: "in" | "out",
      second: string,
      content: string,
      delivered: boolean | null = true
    ): StreamEntry =>
      peerPost({
        id,
        from: direction === "in" ? "agt_2" : AGENT_ID,
        to: direction === "in" ? AGENT_ID : "agt_2",
        text: content,
        delivered,
        at: `2026-09-02T10:00:${second}.000Z`,
      });
    renderFeed(
      [
        blockEntry(
          block({
            id: "m1",
            text: "For you",
            createdAt: "2026-09-02T10:00:00.000Z",
          })
        ),
        side("s1", "out", "01", "Can you take a look?", null),
        side("s2", "out", "02", "Second thought"),
        side("s3", "in", "03", "Looking now"),
        blockEntry(
          block({
            id: "m2",
            text: "Back to you",
            createdAt: "2026-09-02T10:00:04.000Z",
          })
        ),
      ],
      {},
      {
        peers: {
          agt_2: { name: "Reviewer", agentType: "codex", relation: "child" },
        },
      }
    );
    const posts = sidePosts();
    expect(posts).toHaveLength(3);
    const [first, second, third] = posts as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];

    // In the same column as every other row (no indent, no muting): the
    // header's "→ recipient" is what says who it was for.
    for (const post of posts) {
      expect(post.getAttribute("data-side")).toBe("true");
      expect(post.className).toContain("px-4");
      expect(post.className).toContain(POST_TINT.peer);
      const body = Array.from(post.querySelectorAll("div")).find((el) =>
        el.className.includes(POST_BODY_MEASURE)
      );
      expect(body?.className).not.toContain("text-muted-foreground");
    }

    // "sender → recipient" header, the relation badge after a peer sender.
    expect(
      first
        .querySelector("[data-testid='chat-side-header']")
        ?.getAttribute("aria-label")
    ).toBe("builder → Reviewer");
    expect(
      first.querySelector("[data-testid='chat-side-recipient']")?.textContent
    ).toBe("→ Reviewer");
    expect(
      first.querySelector("[data-testid='agent-relation-badge']")
    ).toBeNull();
    expect(
      third.querySelector("[data-testid='chat-side-recipient']")
    ).toBeNull();
    expect(third.querySelector("[data-testid='chat-side-header']")).toBeNull();
    // The reviewer is this agent's child, and says so under its name.
    expect(
      third.querySelector("[data-testid='agent-relation-badge']")?.textContent
    ).toBe("child agent");

    // Narrow screens: the header wraps and the recipient keeps a minimum
    // width instead of collapsing to "→ …" beside a long sender name.
    const header = first.querySelector("[data-testid='chat-side-header']");
    expect(header?.className).toContain("flex-wrap");
    expect(
      first.querySelector("[data-testid='chat-side-recipient']")?.className
    ).toContain("min-w-[8rem]");
    expect(
      first.querySelector("[data-testid='chat-post-author']")?.className
    ).toContain("max-w-full");

    // The sender's avatar on header rows only, no overlay.
    expect(
      first.querySelector("[data-testid='chat-avatar-agent']")
    ).not.toBeNull();
    expect(
      third.querySelector("[data-testid='chat-avatar-agent']")
    ).not.toBeNull();

    // Same sender → same recipient groups; the reply from the other side
    // starts a new group, and the agent's post to the user right before
    // never grouped with the side conversation.
    expect(first.getAttribute("data-grouped")).toBeNull();
    expect(second.getAttribute("data-grouped")).toBe("true");
    expect(
      second.querySelector("[data-testid='chat-avatar-agent']")
    ).toBeNull();
    expect(third.getAttribute("data-grouped")).toBeNull();
    const ownPosts = screen
      .getAllByTestId("chat-message")
      .filter((el) => !el.hasAttribute("data-to-agent"));
    expect(ownPosts[1]!.getAttribute("data-grouped")).toBeNull();

    // Slow delivery markers appear after the anti-flicker delay.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(
      first.querySelector("[data-testid='chat-delivery-pending']")
    ).not.toBeNull();
    expect(first.textContent).toContain("Sending");
  });

  it("renders a file block as the agent's post with its image, opening the lightbox", () => {
    const { onOpenFile } = renderFeed([
      blockEntry(
        block({
          id: "md1",
          text: "Login page",
          body: FILE_BODY,
          attachments: [
            fileAttachment({
              fileId: 3,
              fileName: "screen.png",
              sizeBytes: 4096,
            }),
          ],
        })
      ),
    ]);
    const card = screen.getByTestId("chat-message");
    expect(card.getAttribute("data-kind")).toBe("file");
    expect(
      card.querySelector("[data-testid='chat-post-author']")?.textContent
    ).toBe("builder");
    expect(card.textContent).toContain("Login page");
    const image = screen.getByTestId("chat-attachment-image");
    expect(image.querySelector("img")).toBeTruthy();
    fireEvent.click(image.querySelector("button")!);
    expect(onOpenFile).toHaveBeenCalledWith(3, undefined, {
      captions: [""],
      index: 0,
    });
  });
});

describe("ChatFeed enter animation", () => {
  const at = (hhmm: string) => `2026-09-02T${hhmm}:00.000Z`;
  const enterOf = (el: Element) =>
    el.closest('[data-testid="chat-entry-enter"]');

  it("fades in what arrives after the first render, never what was there or paged in above", () => {
    const first = blockEntry(
      block({ id: "a1", text: "first", createdAt: at("10:00") })
    );
    const { rerenderWith } = renderFeed([first]);
    expect(enterOf(screen.getByTestId("chat-message"))).toBeNull();

    // A new post arrives.
    rerenderWith([
      first,
      blockEntry(block({ id: "a2", text: "second", createdAt: at("10:02") })),
    ]);
    const [one, two] = screen.getAllByTestId("chat-message");
    expect(enterOf(one!)).toBeNull();
    expect(enterOf(two!)).not.toBeNull();
    expect(enterOf(two!)!.className).toContain("animate-chat-enter");
    expect(enterOf(two!)!.className).toContain("motion-reduce:animate-none");

    // Still fading when the same list renders again.
    rerenderWith([
      first,
      blockEntry(block({ id: "a2", text: "second", createdAt: at("10:02") })),
    ]);
    expect(enterOf(screen.getAllByTestId("chat-message")[1]!)).not.toBeNull();

    // "Load older" puts an earlier page above: no animation for it.
    rerenderWith([
      blockEntry(block({ id: "a0", text: "older", createdAt: at("09:00") })),
      first,
      blockEntry(block({ id: "a2", text: "second", createdAt: at("10:02") })),
    ]);
    const posts = screen.getAllByTestId("chat-message");
    expect(posts[0]!.textContent).toContain("older");
    expect(enterOf(posts[0]!)).toBeNull();
    expect(enterOf(posts[1]!)).toBeNull();
    expect(enterOf(posts[2]!)).not.toBeNull();
  });

  it("fades in a live row that lands below the newest by time", () => {
    // A child's post published late sorts under the newest post; it is
    // still an arrival, not a page of older rows.
    const first = blockEntry(
      block({ id: "a1", text: "first", createdAt: at("10:00") })
    );
    const last = blockEntry(
      block({ id: "a2", text: "second", createdAt: at("10:05") })
    );
    const { rerenderWith } = renderFeed([first, last]);
    rerenderWith([
      first,
      peerPost({
        id: "late",
        from: "agt_2",
        to: AGENT_ID,
        text: "Landed late",
        at: at("10:03"),
      }),
      last,
    ]);
    expect(enterOf(sidePosts()[0]!)).not.toBeNull();
  });

  it("keeps the same fading row when the server timestamps a sent message", () => {
    const { rerenderWith } = renderFeed([]);
    const sent = block({
      id: "sent",
      author: { kind: "user" },
      text: "hey",
      createdAt: at("10:00"),
    });
    rerenderWith([blockEntry(sent)]);
    const row = enterOf(screen.getByTestId("chat-message"));
    expect(row?.className).toContain("animate-chat-enter");
    rerenderWith([blockEntry({ ...sent, createdAt: at("10:01") })]);
    expect(enterOf(screen.getByTestId("chat-message"))).toBe(row);
  });

  it("fades a post edited in place in again", () => {
    const original = block({
      id: "a1",
      text: "draft",
      createdAt: at("10:00"),
      updatedAt: at("10:00"),
    });
    const { rerenderWith } = renderFeed([blockEntry(original)]);
    expect(enterOf(screen.getByTestId("chat-message"))).toBeNull();

    rerenderWith([
      blockEntry({ ...original, text: "final", updatedAt: at("10:05") }),
    ]);
    const edited = screen.getByTestId("chat-message");
    expect(edited.textContent).toContain("final");
    expect(enterOf(edited)).not.toBeNull();
  });
});

describe("reactions", () => {
  it("shows a chip per reaction with its delivery state, and clicking one removes it", () => {
    const onToggleReaction = vi.fn();
    renderFeed(
      [
        blockEntry(
          block({
            id: "m1",
            reactions: [
              reaction("👍", true),
              reaction("🎉", null),
              reaction("👀", false),
            ],
          })
        ),
      ],
      {},
      { onToggleReaction }
    );
    const chips = screen.getAllByTestId("chat-reaction");
    expect(chips.map((chip) => chip.getAttribute("data-emoji"))).toEqual([
      "👍",
      "🎉",
      "👀",
    ]);
    expect(chips.map((chip) => chip.getAttribute("data-delivered"))).toEqual([
      "true",
      "null",
      "false",
    ]);
    expect(chips[2]!.getAttribute("title")).toMatch(/Not delivered/);
    fireEvent.click(chips[0]!);
    expect(onToggleReaction).toHaveBeenCalledWith("m1", "👍", true);
  });

  it("adds a reaction from the picker, and takes back one the message already has", async () => {
    const onToggleReaction = vi.fn();
    renderFeed(
      [blockEntry(block({ id: "m1", reactions: [reaction("👍", true)] }))],
      {},
      { onToggleReaction }
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Message actions" }), {
      key: "ArrowDown",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "React" }));
    const picker = await screen.findByRole("dialog", {
      name: "React to message",
    });
    const thumbs = within(picker).getByRole("button", {
      name: "Remove 👍 reaction",
    });
    expect(thumbs.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(
      within(picker).getByRole("button", { name: "React with 🎉" })
    );
    expect(onToggleReaction).toHaveBeenCalledWith("m1", "🎉", false);
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "React to message" })
      ).toBeNull()
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Message actions" }), {
      key: "ArrowDown",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "React" }));
    fireEvent.click(
      within(
        await screen.findByRole("dialog", { name: "React to message" })
      ).getByRole("button", { name: "Remove 👍 reaction" })
    );
    expect(onToggleReaction).toHaveBeenLastCalledWith("m1", "👍", true);
  });

  it("shows the agent's reactions on the user's post as labels the user cannot remove", () => {
    const onToggleReaction = vi.fn();
    renderFeed(
      [
        blockEntry(
          block({
            id: "u1",
            authorKind: "user",
            text: "Can you check the logs?",
            delivered: true,
            reactions: [reaction("👀", null, "agent")],
          })
        ),
      ],
      {},
      { onToggleReaction }
    );
    const chip = screen.getByTestId("chat-reaction");
    expect(chip.tagName).toBe("SPAN");
    expect(chip.getAttribute("data-author-kind")).toBe("agent");
    expect(chip.getAttribute("title")).toBe("builder reacted 👀");
    fireEvent.click(chip);
    expect(onToggleReaction).not.toHaveBeenCalled();
  });

  it("offers React in overflow on both authors and while the agent is stopped", async () => {
    const onToggleReaction = vi.fn();
    renderFeed(
      [
        blockEntry(block({ id: "u1", authorKind: "user", text: "mine" })),
        blockEntry(block({ id: "a1", createdAt: "2026-09-02T10:10:00.000Z" })),
      ],
      { answersDisabled: true },
      { onToggleReaction }
    );
    for (const id of ["u1", "a1"]) {
      const post = document.querySelector(`[data-block-id="${id}"]`)!;
      fireEvent.keyDown(
        within(post as HTMLElement).getByRole("button", {
          name: "Message actions",
        }),
        { key: "ArrowDown" }
      );
      const react = await screen.findByRole("menuitem", { name: "React" });
      expect(react.getAttribute("aria-disabled")).not.toBe("true");
      fireEvent.click(react);
      const picker = await screen.findByRole("dialog", {
        name: "React to message",
      });
      expect(picker.getAttribute("aria-modal")).not.toBe("true");
      fireEvent.click(
        within(picker).getByRole("button", { name: "React with 🎉" })
      );
      expect(onToggleReaction).toHaveBeenLastCalledWith(id, "🎉", false);
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "React to message" })
        ).toBeNull()
      );
    }
  });

  it("settles a local self-message reaction without pretending to deliver it to an agent and allows removal", async () => {
    const onToggleReaction = vi.fn();
    renderFeed(
      [
        blockEntry(
          block({
            id: "self",
            authorKind: "user",
            reactions: [reaction("👍", null)],
          })
        ),
      ],
      { answersDisabled: true },
      { onToggleReaction }
    );
    const chip = screen.getByRole("button", {
      name: "Remove your 👍 reaction",
    });
    expect((chip as HTMLButtonElement).disabled).toBe(false);
    expect(chip.title).not.toMatch(
      /Sending your reaction|Sent to the agent|Not delivered/
    );
    await waitFor(() => expect(chip.style.opacity).toBe("1"));
    fireEvent.click(chip);
    expect(onToggleReaction).toHaveBeenCalledWith("self", "👍", true);
  });
  it("still protects an optimistic local self-message reaction from removal", () => {
    const onToggleReaction = vi.fn();
    renderFeed(
      [
        blockEntry(
          block({
            id: "self",
            authorKind: "user",
            reactions: [{ ...reaction("🎉", null), id: "optimistic:🎉" }],
          })
        ),
      ],
      {},
      { onToggleReaction }
    );
    const chip = screen.getByRole("button", { name: "Your 🎉 reaction" });
    expect((chip as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(chip);
    expect(onToggleReaction).not.toHaveBeenCalled();
  });

  it("does not offer to remove a reaction whose add is still in flight", () => {
    const onToggleReaction = vi.fn();
    renderFeed(
      [
        blockEntry(
          block({
            id: "a1",
            reactions: [{ ...reaction("🎉", null), id: "optimistic:🎉" }],
          })
        ),
      ],
      {},
      { onToggleReaction }
    );
    const chip = screen.getByTestId("chat-reaction") as HTMLButtonElement;
    expect(chip.disabled).toBe(true);
    expect(chip.getAttribute("aria-label")).toBe("Your 🎉 reaction");
    fireEvent.click(chip);
    expect(onToggleReaction).not.toHaveBeenCalled();
  });
});
describe("turn entries", () => {
  const AT = "2026-09-04T10:00:00.000Z";
  const ENDED = "2026-09-04T10:00:09.000Z";
  const READ_STEP: ChatTurnStep = {
    id: "stream:13",
    kind: "read",
    label: "Read README.md",
    status: "ok",
    startedAt: "2026-09-04T10:00:01.000Z",
    endedAt: "2026-09-04T10:00:02.000Z",
    durMs: 1000,
    detail: { toolKind: "read" },
  };
  /**
   * The agent's answer block with its turn attached, settled unless the
   * turn says otherwise. `text` is the block's: the answer once the turn
   * landed, empty while it runs.
   */
  function turn(
    overrides: Partial<ChatTurnEntry> = {},
    text = "It documents the CLI."
  ): StreamEntry {
    return turnEntry({
      id: "turn:12",
      text,
      createdAt: AT,
      turn: {
        updatedAt: ENDED,
        prompt: { source: "chat", text: "read the readme", attachments: [] },
        trace: {
          startedAt: AT,
          endedAt: ENDED,
          finalResult: "ok",
          steps: [READ_STEP],
        },
        ...overrides,
      },
    });
  }
  /** The user's message that opened the turn: a row of its own, above it. */
  const prompt = blockEntry(
    block({
      id: "u1",
      authorKind: "user",
      text: "read the readme",
      delivered: true,
      createdAt: "2026-09-04T09:59:59.000Z",
    })
  );

  it("draws the prompt as the user's row and the answer as the agent's post with its step list", async () => {
    const onOpenThread = vi.fn();
    renderFeed(
      [prompt, turn()],
      {},
      { onOpenThread, onToggleReaction: vi.fn() }
    );
    const [user, answer] = screen.getAllByTestId("chat-message");
    expect(user!.getAttribute("data-author")).toBe("user");
    expect(user!.textContent).toContain("read the readme");
    expect(answer!.getAttribute("data-author")).toBe("agent");
    expect(answer!.getAttribute("data-origin")).toBe("turn");
    expect(answer!.getAttribute("data-block-id")).toBe("turn:12");
    expect(answer!.getAttribute("data-group-start")).toBe("true");
    expect(answer!.textContent).toContain("It documents the CLI.");
    // The turn draws no prompt of its own.
    expect(answer!.textContent).not.toContain("read the readme");
    const body = screen.getByTestId("chat-turn");
    expect(body.getAttribute("data-turn-id")).toBe("turn:12");
    expect(body.getAttribute("data-settled")).toBe("true");
    expect(
      body.querySelector('[data-testid="harness-activity-fold"]')
    ).not.toBeNull();
    // A post like any other of the agent's: a thread opens on it and a
    // reaction can land on it.
    fireEvent.keyDown(
      within(answer!).getByRole("button", { name: "Message actions" }),
      { key: "ArrowDown" }
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Reply in thread" })
    );
    expect(onOpenThread).toHaveBeenCalledWith("turn:12");
    expect(
      within(answer!).getByRole("button", { name: "Message actions" })
    ).toBeTruthy();
  });

  it("repaints the same row with the answer once the turn settles", () => {
    getDefaultStore().set(chatShowProgressTextAtom, true);
    const running = turn(
      {
        settled: false,
        result: { text: "so far", streaming: true },
        trace: { startedAt: AT, steps: [READ_STEP] },
      },
      ""
    );
    const { rerenderWith } = renderFeed([prompt, running]);
    const before = screen.getAllByTestId("chat-message")[1]!;
    expect(before.getAttribute("data-block-id")).toBe("turn:12");
    // The reply is in the message as it is written, before it settles.
    expect(before.textContent).toContain("so far");
    expect(screen.getByTestId("chat-turn-live-text")).toBeTruthy();
    expect(
      screen.getByTestId("chat-turn").getAttribute("data-settled")
    ).toBeNull();
    rerenderWith([prompt, turn()]);
    const after = screen.getAllByTestId("chat-message")[1]!;
    expect(after.getAttribute("data-block-id")).toBe("turn:12");
    expect(after.textContent).toContain("It documents the CLI.");
    expect(screen.getByTestId("chat-turn").getAttribute("data-settled")).toBe(
      "true"
    );
  });

  it("shows a turn run by another agent as a post under that agent's name", () => {
    renderFeed(
      [
        turnEntry({
          id: "turn:kid",
          author: { kind: "agent", agentId: "agt_2" },
          text: "Reviewed.",
          createdAt: AT,
        }),
      ],
      {},
      { peers: REVIEWER_PEER }
    );
    const post = screen.getByTestId("chat-message");
    expect(post.getAttribute("data-author")).toBe("peer");
    expect(post.getAttribute("data-origin")).toBe("turn");
    expect(screen.getByTestId("chat-post-author").textContent).toBe("Reviewer");
    expect(post.textContent).toContain("Reviewed.");
    expect(screen.getByTestId("chat-turn").getAttribute("data-turn-id")).toBe(
      "turn:kid"
    );
  });

  it("lifts what the agent produced mid-turn into the turn's post", () => {
    const file = blockEntry(
      block({
        id: "md1",
        text: "Login page",
        body: FILE_BODY,
        attachments: [
          fileAttachment({ fileId: 3, fileName: "screen.png", sizeBytes: 1 }),
        ],
        createdAt: "2026-09-04T10:00:03.000Z",
      })
    );
    renderFeed([prompt, turn(), file]);
    const posts = screen.getAllByTestId("chat-message");
    expect(posts.map((p) => p.getAttribute("data-block-id"))).toEqual([
      "u1",
      "turn:12",
    ]);
    expect(
      within(posts[1]!).getByTestId("chat-turn-attachments").textContent
    ).toContain("Login page");
  });

  it("keeps a turn out of every author group and resets the run behind it", () => {
    const rows = layoutFeed(
      [
        blockEntry(
          block({
            id: "m1",
            authorKind: "agent",
            text: "before",
            createdAt: "2026-09-04T09:59:00.000Z",
            updatedAt: "2026-09-04T09:59:00.000Z",
          })
        ),
        turn(),
        blockEntry(
          block({
            id: "m2",
            authorKind: "agent",
            text: "after",
            createdAt: "2026-09-04T10:00:10.000Z",
            updatedAt: "2026-09-04T10:00:10.000Z",
          })
        ),
      ],
      makeCtx(),
      new Date("2026-09-04T12:00:00.000Z")
    );
    const entries = rows.filter((r) => r.kind === "entry");
    expect(entries.map((r) => [r.entry.id, r.grouped, r.rule])).toEqual([
      ["m1", false, false],
      ["turn:12", false, false],
      // Two agent posts five minutes apart would group; the turn between
      // them ends the run, so the second opens a fresh header.
      ["m2", false, true],
    ]);
  });

  it("keys a turn's growth on its newest row, steps, answer and settled state", () => {
    const running = { settled: false, result: { text: "a", streaming: true } };
    const base = turn(running, "");
    const grown = turn(
      { ...running, updatedAt: "2026-09-04T10:00:11.000Z" },
      ""
    );
    expect(entryGrowthKey(base)).not.toBe(entryGrowthKey(grown));
    const stepped = turn(
      {
        ...running,
        trace: {
          startedAt: AT,
          steps: [READ_STEP, { ...READ_STEP, id: "stream:14" }],
        },
      },
      ""
    );
    expect(entryGrowthKey(stepped)).not.toBe(entryGrowthKey(base));
    // Landing: the block takes the answer as its text and the turn settles.
    const landed = turn();
    expect(entryGrowthKey(grown)).not.toBe(entryGrowthKey(landed));
    // The fade-in version is the block's birth, which never moves, so
    // neither growth nor the landing remounts the entry and collapses an
    // expanded step.
    expect(entryVersion(base)).toBe(entryVersion(grown));
    expect(entryVersion(base)).toBe(entryVersion(landed));
  });

  it("does not re-enter a streaming turn as it grows", () => {
    const running = { settled: false, result: { text: "a", streaming: true } };
    const { result, rerender } = renderHook(
      ({ entries }: { entries: StreamEntry[] }) => useEnteringEntries(entries),
      { initialProps: { entries: [turn(running, "")] } }
    );
    const later = blockEntry(
      block({
        id: "u9",
        authorKind: "user",
        text: "and then?",
        createdAt: "2026-09-04T10:00:20.000Z",
      })
    );
    rerender({ entries: [turn(running, ""), later] });
    expect(result.current.has("u9")).toBe(true);
    rerender({
      entries: [
        turn(
          {
            ...running,
            updatedAt: "2026-09-04T10:00:15.000Z",
            result: { text: "abc", streaming: true },
          },
          ""
        ),
        later,
      ],
    });
    expect(result.current.has("turn:12")).toBe(false);
  });

  it("does not fade in an own send that a reveal brings back", () => {
    const seen = blockEntry(
      block({ id: "seen", createdAt: "2026-09-04T10:00:00.000Z" })
    );
    const send = blockEntry(
      block({
        id: "send",
        toAgentId: "agt_2",
        createdAt: "2026-09-04T10:00:10.000Z",
      })
    );
    const { result, rerender } = renderHook(
      ({ entries }: { entries: StreamEntry[] }) =>
        useEnteringEntries(entries, "agt_1"),
      { initialProps: { entries: [seen] } }
    );
    rerender({ entries: [seen, send] });
    expect(result.current.has("send")).toBe(false);
  });

  it("takes a turn's word for a question its own chat row has not caught up on", () => {
    const question = block({
      id: "q1",
      authorKind: "agent",
      text: "Scope choice?",
      body: questionBody([{ label: "Narrow" }], { allowFreeform: true }),
      createdAt: "2026-09-04T10:00:05.000Z",
      updatedAt: "2026-09-04T10:00:05.000Z",
    });
    // The card still says unanswered, and no turn contradicts it.
    expect(
      latestOpenFreeformQuestion([
        turn({ questions: [{ messageId: "q1", answered: false }] }),
        blockEntry(question),
      ])?.id
    ).toBe("q1");
    // The turn is republished on every flush, so its answered state is the
    // fresher one: the composer stops offering to answer a closed question.
    expect(
      latestOpenFreeformQuestion([
        turn({ questions: [{ messageId: "q1", answered: true }] }),
        blockEntry(question),
      ])
    ).toBeNull();
    // A turn that names no question changes nothing.
    expect(latestOpenFreeformQuestion([turn(), blockEntry(question)])?.id).toBe(
      "q1"
    );
  });
});

describe("@mentions in messages", () => {
  it("decorates agent prose while preserving code and unknown mentions", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "agent-mentions",
            authorKind: "agent",
            text: "Ask **@reviewer** and @unknown. `@reviewer` stays code.",
          })
        ),
      ],
      {},
      {
        peers: {
          agt_rev: {
            name: "reviewer",
            agentType: "codex",
            relation: "child",
            seat: 2,
          },
        },
        agentSeat: 1,
      }
    );
    const mentions = screen.getAllByTestId("chat-mention");
    expect(mentions).toHaveLength(1);
    expect(mentions[0]?.getAttribute("data-agent-id")).toBe("agt_rev");
    expect(screen.getByText("@reviewer", { selector: "code" })).toBeTruthy();
  });

  it("says whom the post was for and paints the names", () => {
    const peers = {
      agt_rev: {
        name: "reviewer",
        agentType: "codex",
        relation: "child" as const,
        seat: 2,
      },
      agt_build: {
        name: "builder",
        agentType: "claude",
        relation: "child" as const,
        seat: 3,
      },
    };
    renderFeed(
      [
        blockEntry(
          block({
            id: "m1",
            authorKind: "user",
            text: "@builder take it, @reviewer check it",
            toAgentId: "agt_build",
            body: {
              kind: "text",
              data: { mentions: ["agt_build", "agt_rev"] },
              state: null,
            },
          })
        ),
        blockEntry(
          block({
            id: "m2",
            authorKind: "user",
            text: "plain, for the page's agent",
          })
        ),
      ],
      {},
      { peers, agentSeat: 1 }
    );
    const posts = screen.getAllByTestId("chat-message");
    expect(
      posts[0]!.querySelector('[data-testid="chat-side-recipient"]')
        ?.textContent
    ).toContain("builder, reviewer");
    expect(
      posts[0]!.querySelectorAll('[data-testid="chat-mention"]')
    ).toHaveLength(2);
    // A post for the page's own agent says nothing about it.
    expect(
      posts[1]!.querySelector('[data-testid="chat-side-recipient"]')
    ).toBeNull();
  });
});

describe("delivery receipts in the feed", () => {
  it("shows a receipt when a queued post becomes delivered and received in one update", () => {
    const queued = block({
      id: "live-receipt",
      authorKind: "user",
      delivered: null,
      delivery: [{ agentId: AGENT_ID, state: "held" }],
    });
    const { rerenderWith } = renderFeed([blockEntry(queued)]);
    expect(screen.getByTestId("chat-held-hint")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send now" })).toBeTruthy();
    rerenderWith([
      blockEntry({
        ...queued,
        delivered: true,
        delivery: [
          {
            agentId: AGENT_ID,
            state: "delivered",
            receipt: { pickedUpAt: "2026-09-25T20:00:00Z" },
          },
        ],
      }),
    ]);
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    expect(screen.getByTestId("chat-receipt-received")).toBeTruthy();
  });

  it("waits for every recipient before briefly confirming a mixed queued delivery", () => {
    vi.useFakeTimers();
    const queued = block({
      id: "mixed-receipt",
      authorKind: "user",
      delivered: null,
      delivery: [
        { agentId: "agt_2", state: "held" },
        { agentId: "agt_3", state: "held" },
      ],
    });
    const { rerenderWith } = renderFeed(
      [blockEntry(queued)],
      {},
      {
        peers: {
          agt_2: { name: "reviewer", agentType: "claude", relation: "child" },
          agt_3: { name: "scout", agentType: "codex", relation: "child" },
        },
      }
    );
    const pickedUp = {
      agentId: "agt_2",
      state: "delivered" as const,
      receipt: { pickedUpAt: "2026-09-25T20:00:00Z" },
    };
    rerenderWith([
      blockEntry({
        ...queued,
        delivery: [pickedUp, { agentId: "agt_3", state: "held" }],
      }),
    ]);
    expect(screen.getByTestId("chat-delivery-indicator")).toBeTruthy();
    act(() => vi.advanceTimersByTime(600));
    rerenderWith([
      blockEntry({
        ...queued,
        delivered: true,
        delivery: [
          pickedUp,
          {
            agentId: "agt_3",
            state: "delivered",
            receipt: { pickedUpAt: null },
          },
        ],
      }),
    ]);
    expect(screen.queryByTestId("chat-receipt-received")).toBeNull();
    expect(screen.getByTestId("chat-receipt-sent")).toBeTruthy();
    rerenderWith([
      blockEntry({
        ...queued,
        delivered: true,
        delivery: [
          pickedUp,
          {
            agentId: "agt_3",
            state: "delivered",
            receipt: { pickedUpAt: "2026-09-25T20:00:01Z" },
          },
        ],
      }),
    ]);
    expect(screen.getByTestId("chat-receipt-received")).toBeTruthy();
    act(() => vi.advanceTimersByTime(2100));
    expect(screen.queryByTestId("chat-receipt-received")).toBeNull();
  });

  it("keeps completed history quiet and distinguishes waiting recipients", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "receipt",
            authorKind: "user",
            delivered: true,
            delivery: [
              {
                agentId: "agt_2",
                state: "delivered",
                receipt: { pickedUpAt: "2026-09-25T20:00:00Z" },
              },
              {
                agentId: "agt_3",
                state: "delivered",
                receipt: { pickedUpAt: null },
              },
            ],
          })
        ),
      ],
      {},
      {
        peers: {
          agt_2: { name: "reviewer", agentType: "claude", relation: "child" },
          agt_3: { name: "scout", agentType: "codex", relation: "child" },
        },
      }
    );
    expect(screen.queryByTestId("chat-receipt-received")).toBeNull();
    expect(screen.getByTestId("chat-receipt-sent")).toBeTruthy();
    const indicator = screen.getByTestId("chat-delivery-indicator");
    expect(indicator.closest('[data-testid="chat-post-action"]')).toBeNull();
    expect(indicator.getAttribute("aria-label")).toBe(
      "Sent · 1 of 2 agents received it"
    );
    expect(
      screen.queryByRole("button", { name: "Message delivery details" })
    ).toBeNull();
  });
});

describe("response backlinks", () => {
  it("gives repeated clicks a fresh jump nonce and keeps the child view", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "response",
            streamId: AGENT_ID,
            author: { kind: "agent", agentId: "agt_child" },
            body: {
              kind: "text",
              state: null,
              data: {
                responseTo: ["source-message"],
                responseToThreadId: null,
              },
            },
            text: "Answer",
          })
        ),
      ],
      {},
      { agentId: "agt_child" }
    );
    const link = screen.getByRole("link", {
      name: "In response to your message",
    });
    expect(link.getAttribute("href")).toBe(
      "/agents/agt_child?block=source-message"
    );
    fireEvent.click(link);
    const first = JSON.parse(screen.getByTestId("jump-location").textContent!);
    expect(first.pathname).toBe("/agents/agt_child");
    expect(first.state.blockJump).toBeTruthy();
    fireEvent.click(link);
    const second = JSON.parse(screen.getByTestId("jump-location").textContent!);
    expect(second.state.blockJump).not.toBe(first.state.blockJump);
  });

  it.each([null, "child-home"])(
    "uses the resolved conversation for queued inline answers (%s)",
    async (threadId) => {
      const { api } = await import("@/lib/api");
      vi.mocked(api).mockClear();
      const reply = block({
        id: "inline-queued",
        authorKind: "user",
        streamId: AGENT_ID,
        threadId: "question-storage-thread",
        body: {
          kind: "text",
          state: null,
          data: {
            inlineAnswer: true,
            inlineAnswerConversation: { streamId: AGENT_ID, threadId },
          },
        },
        delivery: [{ agentId: AGENT_ID, state: "held" }],
      });
      renderFeed(
        [
          blockEntry(
            block({
              id: "ask",
              streamId: AGENT_ID,
              body: questionBody([{ label: "Yes" }], {
                state: answered("Yes"),
              }),
              inputReply: reply,
            })
          ),
        ],
        {},
        {},
        [
          {
            id: AGENT_ID,
            activity: "working",
            inputState: {
              active: true,
              steeringSupported: true,
              interruptSupported: true,
              conversation: { streamId: AGENT_ID, threadId: null },
            },
          } as Agent,
        ]
      );
      const send = screen.getByRole("button", { name: "Send now" });
      expect(send.getAttribute("data-send-now")).toBe("send-now");
      fireEvent.click(send);
      await waitFor(() =>
        expect(api).toHaveBeenCalledWith(
          `/api/v1/streams/${AGENT_ID}/blocks/inline-queued/send-now`,
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ interrupt: false }),
          })
        )
      );
    }
  );

  it("withdraws a queued inline answer using its delivery record ID", async () => {
    const { api } = await import("@/lib/api");
    vi.mocked(api).mockClear();
    renderFeed([
      blockEntry(
        block({
          id: "ask",
          streamId: AGENT_ID,
          body: questionBody([{ label: "Yes" }], { state: answered("Yes") }),
          inputReply: block({
            id: "inline-withdraw",
            authorKind: "user",
            streamId: AGENT_ID,
            body: { kind: "text", state: null, data: { inlineAnswer: true } },
            delivery: [{ agentId: AGENT_ID, state: "held" }],
          }),
        })
      ),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(
        `/api/v1/streams/${AGENT_ID}/blocks/inline-withdraw`,
        { method: "DELETE" }
      )
    );
  });

  it("offers Send now for held recipients regardless of delivered recipients' work", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "mixed-held",
            authorKind: "user",
            delivered: null,
            streamId: AGENT_ID,
            threadId: null,
            delivery: [
              { agentId: "agt_done", state: "delivered" },
              { agentId: "agt_held", state: "held" },
            ],
          })
        ),
      ],
      {},
      {},
      [
        {
          id: "agt_done",
          activity: "working",
          inputState: {
            active: true,
            steeringSupported: true,
            conversation: { streamId: AGENT_ID, threadId: "elsewhere" },
          },
        } as Agent,
        {
          id: "agt_held",
          activity: "working",
          inputState: {
            active: true,
            steeringSupported: true,
            conversation: { streamId: AGENT_ID, threadId: null },
          },
        } as Agent,
      ]
    );
    expect(screen.getByRole("button", { name: "Send now" })).toBeTruthy();
  });

  it("offers Send now as an interrupt when the running turn is in another discussion", async () => {
    const { api } = await import("@/lib/api");
    vi.mocked(api).mockClear();
    renderFeed(
      [
        blockEntry(
          block({
            id: "elsewhere",
            authorKind: "user",
            delivered: null,
            streamId: AGENT_ID,
            threadId: null,
            delivery: [{ agentId: AGENT_ID, state: "held" }],
          })
        ),
      ],
      {},
      {},
      [
        {
          id: AGENT_ID,
          activity: "working",
          inputState: {
            active: true,
            steeringSupported: true,
            interruptSupported: true,
            conversation: { streamId: AGENT_ID, threadId: "other-thread" },
          },
        } as Agent,
      ]
    );
    const button = screen.getByRole("button", {
      name: "Send now (stops current turn)",
    });
    expect(button.getAttribute("data-send-now")).toBe("interrupt");
    expect(button.getAttribute("aria-description")).toContain(
      "Stop the current turn"
    );
    fireEvent.click(button);
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(
        `/api/v1/streams/${AGENT_ID}/blocks/elsewhere/send-now`,
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ interrupt: true }),
        })
      )
    );
  });

  it("withholds Send now when the post can neither steer nor interrupt", () => {
    renderFeed(
      [
        blockEntry(
          block({
            id: "stuck",
            authorKind: "user",
            delivered: null,
            streamId: AGENT_ID,
            threadId: null,
            delivery: [{ agentId: AGENT_ID, state: "held" }],
          })
        ),
      ],
      {},
      {},
      [
        {
          id: AGENT_ID,
          activity: "working",
          inputState: {
            active: true,
            steeringSupported: false,
            interruptSupported: false,
            conversation: { streamId: AGENT_ID, threadId: null },
          },
        } as Agent,
      ]
    );
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  });
});

describe("empty settled turn visibility", () => {
  it("leaves no orphan dividers and does not break adjacent post grouping", () => {
    const first = blockEntry(
      block({ id: "before", createdAt: "2026-09-02T10:00:00.000Z" })
    );
    const blank = turnEntry({
      text: " ",
      createdAt: "2026-09-02T10:01:00.000Z",
    });
    const last = blockEntry(
      block({ id: "after", createdAt: "2026-09-02T10:02:00.000Z" })
    );
    const nextDay = turnEntry({
      text: "",
      createdAt: "2026-09-03T10:00:00.000Z",
    });
    expect(layoutFeed([blank, nextDay], makeCtx())).toEqual([]);
    const rows = layoutFeed([first, blank, last, nextDay], makeCtx());
    expect(rows.filter((row) => row.kind === "divider")).toHaveLength(1);
    expect(rows.filter((row) => row.kind === "entry")).toMatchObject([
      { entry: { id: "before" }, grouped: false },
      { entry: { id: "after" }, grouped: true },
    ]);
  });

  it("removes a live shell on empty settlement and restores late content and thread access", () => {
    getDefaultStore().set(chatShowProgressTextAtom, true);
    const active = turnEntry({
      id: "wake",
      text: "",
      turn: { settled: false },
    });
    const { rerenderWith } = renderFeed(
      [active],
      {},
      { onOpenThread: vi.fn() }
    );
    expect(screen.getByTestId("chat-pending-turn")).toBeTruthy();
    const settled = turnEntry({ id: "wake", text: "" });
    rerenderWith([settled]);
    expect(screen.queryByTestId("chat-pending-turn")).toBeNull();
    expect(screen.queryByTestId("chat-message")).toBeNull();
    expect(document.querySelector('[data-chat-entry-id="wake"]')).toBeNull();

    const late = turnEntry({
      id: "wake",
      text: "",
      turn: { result: { text: "Late answer", streaming: false } },
    });
    rerenderWith([late]);
    expect(screen.getByText("Late answer")).toBeTruthy();

    rerenderWith([
      turnEntry({ id: "wake", text: "", replyCount: 1, unreadReplies: 1 }),
    ]);
    expect(document.querySelector('[data-chat-entry-id="wake"]')).toBeTruthy();
  });

  it("removes partial streaming text when settlement has an authoritative empty result", () => {
    getDefaultStore().set(chatShowProgressTextAtom, true);
    const active = turnEntry({
      id: "partial",
      text: "Stale block snapshot",
      turn: {
        settled: false,
        result: { text: "Partial live answer", streaming: true },
      },
    });
    const { rerenderWith } = renderFeed([active]);
    expect(screen.getByText("Partial live answer")).toBeTruthy();
    const settled = turnEntry({
      id: "partial",
      text: "Stale block snapshot",
      turn: { result: { text: " \n", streaming: false } },
    });
    rerenderWith([settled]);
    expect(document.querySelector('[data-chat-entry-id="partial"]')).toBeNull();
    expect(screen.queryByText("Stale block snapshot")).toBeNull();
    rerenderWith([
      turnEntry({
        id: "partial",
        text: "Stale block snapshot",
        turn: { result: { text: "Late final answer", streaming: false } },
      }),
    ]);
    expect(screen.getByText("Late final answer")).toBeTruthy();
  });

  it("restores a settled owner when an artifact arrives after its empty result", () => {
    const turn = turnEntry({ id: "owner", streamId: AGENT_ID, text: "" });
    const { rerenderWith } = renderFeed([turn]);
    expect(screen.queryByTestId("chat-turn")).toBeNull();
    const artifact = blockEntry(
      block({
        id: "late-file",
        streamId: AGENT_ID,
        createdAt: turn.at,
        text: "Artifact",
        attachments: [
          { type: "link", url: "https://example.com", title: "Report" },
        ],
      })
    );
    rerenderWith([turn, artifact]);
    expect(screen.getByTestId("chat-turn")).toBeTruthy();
    expect(screen.getByTestId("chat-turn-attachments")).toBeTruthy();
    expect(screen.getByText("Artifact")).toBeTruthy();
    expect(
      document.querySelector('[data-chat-entry-id="late-file"]')
    ).toBeNull();
  });
});

describe("recipient labels in agent streams", () => {
  function observation(recipients = [AGENT_ID]) {
    return blockEntry(
      block({
        author: { kind: "system" },
        toAgentId: recipients[0],
        delivery: [],
        body: {
          kind: "text",
          data: {
            recipients,
            systemEvent: {
              version: 1,
              category: "risk",
              summary: "Merge-risk assessment",
              risk: "routine",
            },
          },
          state: null,
        },
      })
    );
  }

  it("hides a system card's own-stream recipient and empty receipt row", () => {
    renderFeed([observation()]);
    expect(screen.queryByTestId("chat-side-recipient")).toBeNull();
    expect(screen.queryByTestId("system-observation-receipt")).toBeNull();
    expect(screen.getByText("Merge-risk assessment")).toBeTruthy();
  });

  it("keeps the recipient in another stream", () => {
    renderFeed(
      [observation()],
      {},
      { agentId: "agt_other", names: { [AGENT_ID]: "builder" } }
    );
    expect(screen.getByTestId("chat-side-recipient").textContent).toContain(
      "builder"
    );
    expect(screen.getByTestId("system-observation-receipt")).toBeTruthy();
  });

  it("keeps all recipients for multi-recipient cards", () => {
    renderFeed(
      [observation([AGENT_ID, "agt_other"])],
      {},
      { names: { agt_other: "helper" } }
    );
    const label = screen.getByTestId("chat-side-recipient");
    expect(label.textContent).toContain("builder");
    expect(label.textContent).toContain("helper");
  });

  it("hides the redundant normal-post recipient including its aria label", () => {
    renderFeed([
      blockEntry(
        block({ toAgentId: AGENT_ID, delivery: [], text: "An update" })
      ),
    ]);
    expect(screen.queryByTestId("chat-side-recipient")).toBeNull();
    expect(screen.queryByLabelText(/→/)).toBeNull();
  });
});
