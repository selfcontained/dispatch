// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import type { Block, StreamEntry } from "@dispatch/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Agent } from "@/components/app/types";

import {
  answered,
  block,
  blockEntry,
  formBody,
  findingBlock,
  findingRecord,
  launchBlock,
  turnEntry,
  questionBody,
  tasksBody,
  reviewBlock,
} from "@/test-utils/blocks";

import { deriveInbox, isOpenInput, useInbox } from "./use-inbox";
import { applyPreviewClosed } from "./use-previews";

const ROOT = "agt_1";
const CHILD = "agt_child";
const at = (hhmm: string): string => `2026-09-19T${hhmm}:00.000Z`;

function question(id: string, by: string, when: string, done = false) {
  const options = [{ label: "Yes" }, { label: "No" }];
  return blockEntry(
    block({
      id,
      author: { kind: "agent", agentId: by },
      text: `Q ${id}?`,
      body: questionBody(options, done ? { state: answered("Yes") } : {}),
      createdAt: when,
    })
  );
}

function link(id: string, by: string, when: string, url: string) {
  return blockEntry(
    block({
      id,
      author: { kind: "agent", agentId: by },
      body: { kind: "link", data: { url, title: id }, state: null },
      createdAt: when,
    })
  );
}

/** A review with two findings, both open unless `resolved`. */
function reviewOf(
  id: string,
  by: string,
  to: string | null,
  when: string,
  resolved = false,
  extra: { threadId?: string } = {}
) {
  const finding = (fid: string) =>
    findingBlock(
      `${id}-${fid}`,
      { severity: "major", title: fid, body: "" },
      {
        author: { kind: "agent", agentId: by },
        reviewId: id,
        record: findingRecord(resolved ? "fixed" : "open"),
      }
    );
  return reviewBlock({
    id,
    author: { kind: "agent", agentId: by },
    toAgentId: to,
    summary: "s",
    findings: [finding("f1"), finding("f2")],
    createdAt: when,
    ...(extra.threadId
      ? { threadId: extra.threadId, replyTo: extra.threadId }
      : {}),
  });
}

function review(
  id: string,
  by: string,
  to: string | null,
  when: string,
  resolved = false
) {
  return blockEntry(reviewOf(id, by, to, when, resolved));
}

/** A child's launch card in the parent's stream, showing what it posted there. */
function card(id: string, child: string, when: string, shown: Block[]) {
  return blockEntry(
    launchBlock({ id, toAgentId: child, createdAt: when, blocks: shown })
  );
}

describe("deriveInbox reviews", () => {
  it("ranks a late review by its own date rather than its old launch without truncating history", () => {
    const late = reviewOf("late", "child", "root", "2026-09-02T14:00:00Z");
    const entries = [
      card("old-launch", "child", "2026-09-02T00:00:00Z", [late]),
      ...Array.from({ length: 12 }, (_, i) =>
        review(
          "r" + i,
          "child",
          "root",
          `2026-09-02T${String(i + 1).padStart(2, "0")}:00:00Z`
        )
      ),
      blockEntry(late),
    ];
    const inbox = deriveInbox(entries, "root", "root");
    expect(inbox.reviews).toHaveLength(13);
    expect(inbox.reviews[0]!.id).toBe("late");
    expect(inbox.reviews.map((r) => r.id)).toContain("r0");
  });

  it("counts attached and standalone copies once across review pages", () => {
    const result = reviewOf("r1", "child", "root", "2026-09-02T10:00:00Z");
    const inbox = deriveInbox(
      [
        card("launch", "child", "2026-09-02T09:00:00Z", [result]),
        blockEntry(result),
      ],
      "root",
      "root"
    );
    expect(inbox.reviews.map((r) => r.id)).toEqual(["r1"]);
  });

  it("lists reviews of the page's agent newest first, open ones before resolved", () => {
    const inbox = deriveInbox(
      [
        review("r-old", CHILD, ROOT, at("09:00")),
        review("r-done", CHILD, ROOT, at("09:30"), true),
        review("r-new", CHILD, ROOT, at("10:00")),
        // A review of someone else's work, on a child's page.
        review("r-other", "agt_x", "agt_y", at("10:30")),
      ],
      ROOT,
      ROOT
    );
    // On the root's page the whole stream counts.
    expect(inbox.reviews.map((r) => r.id)).toEqual([
      "r-other",
      "r-new",
      "r-old",
      "r-done",
    ]);
    // On the child's page: only reviews it wrote or received.
    const childInbox = deriveInbox(
      [
        review("r-mine", CHILD, ROOT, at("09:00")),
        review("r-for-me", "agt_x", CHILD, at("09:30")),
        review("r-other", "agt_x", "agt_y", at("10:30")),
      ],
      CHILD,
      ROOT
    );
    expect(childInbox.reviews.map((r) => r.id)).toEqual([
      "r-other",
      "r-for-me",
      "r-mine",
    ]);
  });

  it("picks up a review a reviewer posted on its launch card", () => {
    const REVIEWER = "agt_reviewer";
    const onCard = reviewOf("r-card", REVIEWER, CHILD, at("09:10"), false, {
      threadId: "card-1",
    });
    const settled = reviewOf(
      "r-card-done",
      REVIEWER,
      CHILD,
      at("09:20"),
      true,
      {
        threadId: "card-2",
      }
    );
    const entries = [
      card("card-1", REVIEWER, at("09:00"), [onCard]),
      card("card-2", REVIEWER, at("09:15"), [settled]),
      review("r-top", CHILD, ROOT, at("09:30")),
    ];
    const inbox = deriveInbox(entries, ROOT, ROOT);
    // Open before resolved, newest first within each.
    expect(inbox.reviews.map((r) => r.id)).toEqual([
      "r-top",
      "r-card",
      "r-card-done",
    ]);
    // Its findings come along, so its standing can be read.
    expect(inbox.reviews[1]!.blocks?.map((b) => b.id)).toEqual([
      "r-card-f1",
      "r-card-f2",
    ]);
    // The reviewed child sees the reviews addressed to it; the launch card
    // itself is no input or link.
    const childInbox = deriveInbox(entries, CHILD, ROOT);
    expect(childInbox.reviews.map((r) => r.id)).toEqual([
      "r-top",
      "r-card",
      "r-card-done",
    ]);
    expect(childInbox.inputs).toEqual([]);
  });
});

describe("isOpenInput", () => {
  it("is an agent's unanswered question or form for people", () => {
    expect(isOpenInput(question("q", ROOT, at("10:00")).block)).toBe(true);
    expect(isOpenInput(question("q", ROOT, at("10:00"), true).block)).toBe(
      false
    );
    const canceled = question("q-canceled", ROOT, at("10:00")).block;
    canceled.state = {
      cancellation: {
        by: { kind: "user" },
        at: "2026-09-22T12:00:00.000Z",
      },
    } as never;
    expect(isOpenInput(canceled)).toBe(false);
    expect(
      isOpenInput(
        block({
          author: { kind: "agent", agentId: ROOT },
          body: formBody([{ id: "f", label: "F", type: "text" }]),
        })
      )
    ).toBe(true);
    // Addressed to another agent: that agent answers, not the user.
    expect(
      isOpenInput({
        ...question("q", ROOT, at("10:00")).block,
        toAgentId: CHILD,
      })
    ).toBe(false);
    expect(isOpenInput(block({ text: "hi" }))).toBe(false);
  });
});

describe("deriveInbox", () => {
  const entries: StreamEntry[] = [
    question("q1", ROOT, at("10:00")),
    question("q2", CHILD, at("10:01")),
    question("q3", ROOT, at("10:02"), true),
    link("l1", ROOT, at("10:03"), "https://example.com/a"),
    link("l2", CHILD, at("10:04"), "https://github.com/o/r/pull/7"),
    link("l3", ROOT, at("10:05"), "https://example.com/a"),
    blockEntry(
      block({
        id: "p1",
        author: { kind: "agent", agentId: ROOT },
        text: "see",
        attachments: [{ type: "pr", url: "https://github.com/o/r/pull/8" }],
        createdAt: at("10:06"),
      })
    ),
  ];

  it("lists every open input in the stream on the root's page, oldest first", () => {
    const inbox = deriveInbox(entries, ROOT, ROOT);
    expect(inbox.inputs.map((b) => b.id)).toEqual(["q1", "q2"]);
  });

  it("lists every authorized input and resource in a child stream", () => {
    const inbox = deriveInbox(entries, CHILD, ROOT);
    expect(inbox.inputs.map((b) => b.id)).toEqual(["q1", "q2"]);
    expect(inbox.links.map((l) => l.url)).toEqual([
      "https://github.com/o/r/pull/8",
      "https://github.com/o/r/pull/7",
    ]);
    expect(inbox.links[0]?.pr).toBe(true);
  });

  it("adds open asks made in threads from the first page's list, deduped and in order", () => {
    const inThread = (id: string, by: string, when: string, done = false) => ({
      ...question(id, by, when, done).block,
      threadId: "card",
      replyTo: "card",
    });
    const openInputs = [
      // Also a row of the feed: listed once.
      question("q1", ROOT, at("10:00")).block,
      inThread("t1", CHILD, at("09:59")),
      inThread("t2", CHILD, at("10:01")),
      // Answered since the page loaded: not open.
      inThread("t3", CHILD, at("10:02"), true),
    ];
    const inbox = deriveInbox(entries, ROOT, ROOT, openInputs);
    expect(inbox.inputs.map((b) => b.id)).toEqual(["t1", "q1", "q2", "t2"]);
    // On the child's page, only its own asks.
    expect(
      deriveInbox(entries, CHILD, ROOT, openInputs).inputs.map((b) => b.id)
    ).toEqual(["t1", "q1", "q2", "t2"]);
    // Another child's ask is not this child's.
    expect(deriveInbox(entries, "agt_other", ROOT, openInputs).inputs).toEqual(
      inbox.inputs
    );
  });

  it("adds links a child posted in its own thread, from the first page's list, in time order", () => {
    const threadLinks = [
      {
        ...link("t9", CHILD, at("10:07"), "https://example.com/child").block,
        threadId: "card",
        replyTo: "card",
      },
      {
        ...link("t8", CHILD, at("10:02"), "https://github.com/o/r/pull/9")
          .block,
        threadId: "card",
        replyTo: "card",
      },
    ];
    const inbox = deriveInbox(entries, ROOT, ROOT, [], threadLinks);
    expect(inbox.links.map((l) => l.url)).toEqual([
      "https://github.com/o/r/pull/8",
      "https://github.com/o/r/pull/7",
      "https://github.com/o/r/pull/9",
    ]);
    // On the child's page, its own links: the thread's and the feed's.
    expect(
      deriveInbox(entries, CHILD, ROOT, [], threadLinks).links.map((l) => l.url)
    ).toEqual([
      "https://github.com/o/r/pull/8",
      "https://github.com/o/r/pull/7",
      "https://github.com/o/r/pull/9",
    ]);
  });

  it("lists links newest first, once per url, marking pull requests", () => {
    const inbox = deriveInbox(entries, ROOT, ROOT);
    expect(inbox.links.map((l) => [l.url, l.pr])).toEqual([
      ["https://github.com/o/r/pull/8", true],
      ["https://github.com/o/r/pull/7", true],
    ]);
    // The newest block with a repeated url is the one kept.
    expect(inbox.links[0]?.blockId).toBe("p1");
  });
});

describe("useInbox", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("does not re-render its page when a stream update leaves the Inbox as it was", async () => {
    // Never answers: the seeded cache is what the hook reads.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {}))
    );
    const queryClient = new QueryClient();
    queryClient.setQueryData<Agent[]>(
      ["agents"],
      [{ id: ROOT, parentAgentId: null } as Agent]
    );
    const feed = (entries: StreamEntry[]) => ({
      pageParams: [undefined],
      pages: [{ entries, hasMore: false, nextCursor: null, unreadCount: 0 }],
    });
    // React Query notifies observers on a timer, not synchronously.
    const update = async (entries: StreamEntry[]) =>
      act(async () => {
        queryClient.setQueryData(["stream", ROOT], feed(entries));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    const turn = (text: string) =>
      turnEntry({ id: "turn_1", streamId: ROOT, text, createdAt: at("10:10") });
    queryClient.setQueryData(
      ["stream", ROOT],
      feed([question("q1", ROOT, at("10:00")), turn("working")])
    );

    let renders = 0;
    const { result } = renderHook(
      () => {
        renders += 1;
        return useInbox(ROOT);
      },
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client: queryClient }, children),
      }
    );
    expect(result.current.inputs.map((b) => b.id)).toEqual(["q1"]);
    const inputs = result.current.inputs;
    const before = renders;

    // A turn moving on: the feed changes, the Inbox does not.
    await update([question("q1", ROOT, at("10:00")), turn("still working")]);
    expect(renders).toBe(before);
    expect(result.current.inputs).toBe(inputs);

    // A new question does move the Inbox.
    await update([
      question("q1", ROOT, at("10:00")),
      turn("still working"),
      question("q2", ROOT, at("10:11")),
    ]);
    expect(result.current.inputs.map((b) => b.id)).toEqual(["q1", "q2"]);
  });

  it("reads the open asks the first page lists", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {}))
    );
    const queryClient = new QueryClient();
    queryClient.setQueryData<Agent[]>(
      ["agents"],
      [{ id: ROOT, parentAgentId: null } as Agent]
    );
    const asked = {
      ...question("t1", CHILD, at("09:00")).block,
      threadId: "card",
      replyTo: "card",
    };
    queryClient.setQueryData(["stream", ROOT], {
      pageParams: [undefined, "c1"],
      pages: [
        {
          entries: [question("q1", ROOT, at("10:00"))],
          hasMore: true,
          nextCursor: "c1",
          unreadCount: 0,
          openInputs: [asked],
        },
        { entries: [], hasMore: false, nextCursor: null, unreadCount: 0 },
      ],
    });
    const { result } = renderHook(() => useInbox(ROOT), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
    expect(result.current.inputs.map((b) => b.id)).toEqual(["t1", "q1"]);
  });
});

describe("useInbox load failures", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
  const page = {
    entries: [],
    hasMore: false,
    nextCursor: null,
    unreadCount: 0,
  };
  const mount = (queryClient: QueryClient) =>
    renderHook(() => useInbox(ROOT), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
  const client = () =>
    new QueryClient({ defaultOptions: { queries: { retry: false } } });

  it("keeps reviews visible after a failed refresh and recovers on Retry", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const queryClient = client();
    const row = review("kept", CHILD, ROOT, at("10:00"));
    const cached = { pageParams: [null], pages: [{ ...page, entries: [row] }] };
    queryClient.setQueryData(["inbox-reviews", ROOT], cached);
    queryClient.setQueryData(["stream", ROOT], cached);
    const { result } = mount(queryClient);
    await vi.waitFor(() => {
      for (const key of ["inbox-reviews", "stream"])
        expect(queryClient.getQueryState([key, ROOT])?.error).toBeTruthy();
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(result.current.reviewsError?.message).toBe("offline");
    expect(result.current.reviews.map((r) => r.id)).toEqual(["kept"]);
    expect(result.current.error).toBeNull();
    vi.mocked(fetch).mockResolvedValue(
      new Response(JSON.stringify({ ...page, entries: [row] }))
    );
    act(() => result.current.retryReviews?.());
    await vi.waitFor(() => expect(result.current.reviewsError).toBeNull());
    expect(result.current.reviews.map((r) => r.id)).toEqual(["kept"]);
  });

  it("does not poll reviews on an idle mounted agent page", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(
        async (_url: unknown) => new Response(JSON.stringify(page))
      );
      vi.stubGlobal("fetch", fetchMock);
      const queryClient = client();
      mount(queryClient);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const reads = () =>
        fetchMock.mock.calls.filter(([url]) =>
          String(url).includes("reviewsOnly")
        ).length;
      expect(reads()).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(reads()).toBe(1);
      queryClient.clear();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a failed first page of reviews", async () => {
    let up = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (!up) throw new Error("offline");
        return new Response(JSON.stringify(page), {
          headers: { "content-type": "application/json" },
        });
      })
    );
    const { result } = mount(client());
    await vi.waitFor(() => expect(result.current.reviewsError).toBeTruthy());
    up = true;
    act(() => result.current.retryReviews?.());
    await vi.waitFor(() => expect(result.current.reviewsError).toBeNull());
  });
});

describe("checklist progress derivation", () => {
  const checklist = (id: string, by = ROOT, extra: Partial<Block> = {}) =>
    block({
      id,
      streamId: ROOT,
      author: { kind: "agent", agentId: by },
      body: tasksBody([{ id: "one", text: "Build" }]),
      ...extra,
    });

  it("chooses the newest version across a page, shown blocks and the supplemental collection", () => {
    const old = checklist("plan");
    const current = checklist("plan", ROOT, {
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    if (current.kind !== "tasks") throw new Error("fixture");
    current.state = { items: { one: "now" } };
    const shown = block({ blocks: [old] });
    const inbox = deriveInbox(
      [blockEntry(shown), blockEntry(current)],
      ROOT,
      ROOT,
      [],
      [],
      [old]
    );
    expect(inbox.checklists).toEqual([current]);
    const done = {
      ...current,
      state: { items: { one: "done" as const } },
      updatedAt: "2026-10-02T00:00:00.000Z",
    };
    expect(
      deriveInbox([blockEntry(current)], ROOT, ROOT, [], [], [done]).checklists
    ).toEqual([done]);
  });

  it("ignores the retired preference while preserving stream isolation", () => {
    const root = checklist("root");
    const home = checklist("child-home", CHILD, { threadId: "launch" });
    const surfaced = checklist("child-outcome", CHILD);
    const foreign = checklist("task-only", ROOT, { streamId: "tsk_other" });
    const user = checklist("user", ROOT, { author: { kind: "user" } });
    const all = [root, home, surfaced, foreign, user];
    expect(
      deriveInbox([], ROOT, ROOT, [], [], all, false).checklists.map(
        (b) => b.id
      )
    ).toEqual(["root", "child-outcome", "child-home"]);
    expect(
      deriveInbox([], CHILD, ROOT, [], [], all, false).checklists.map(
        (b) => b.id
      )
    ).toEqual(["root", "child-outcome", "child-home"]);
    const inbox = deriveInbox([], ROOT, ROOT, [], [], all, true);
    expect(inbox.checklists).toHaveLength(3);
    expect(inbox.inputs).toEqual([]);
  });

  it("bounds completed history across loaded pages and thread supplements", () => {
    const lists = Array.from({ length: 20 }, (_, i) =>
      checklist(String(i), ROOT, {
        createdAt: `2026-10-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
      })
    );
    expect(
      deriveInbox(
        lists.map(blockEntry),
        ROOT,
        ROOT,
        [],
        [],
        lists.slice(10)
      ).checklists.map((b) => b.id)
    ).toEqual(
      lists
        .slice(-12)
        .reverse()
        .map((b) => b.id)
    );
  });
});

describe("typed inbox resources", () => {
  const preview = (id: string, extra: Partial<Block> = {}) =>
    block({
      id,
      streamId: ROOT,
      author: { kind: "agent", agentId: ROOT },
      attachments: [
        {
          type: "preview",
          previewId: "prv_fixture0003",
          port: 3000,
          path: "/",
          runnerLabel: null,
          openUrl: "/api/v1/previews/prv_fixture0003/open",
          url: "http://192.168.1.2:4321",
          title: "Web preview",
        },
      ],
      ...extra,
    });

  it("filters before the resource window, dedups exact URLs and keeps latest block copies", () => {
    const resource = preview("resource");
    const generic = Array.from({ length: 250 }, (_, i) =>
      blockEntry(
        block({
          id: `generic-${i}`,
          streamId: ROOT,
          attachments: [{ type: "link", url: `https://example.com/${i}` }],
          createdAt: "2026-10-01T00:00:00Z",
        })
      )
    );
    const duplicate = preview("duplicate", {
      createdAt: "2026-09-03T00:00:00Z",
    });
    const inbox = deriveInbox(
      [blockEntry(resource), ...generic],
      ROOT,
      ROOT,
      [],
      [duplicate]
    );
    expect(inbox.links).toHaveLength(1);
    expect(inbox.links[0]).toMatchObject({
      kind: "preview",
      pr: false,
      blockId: "duplicate",
      previewAgentId: ROOT,
    });
    const removed = {
      ...resource,
      attachments: [],
      updatedAt: "2026-10-02T00:00:00Z",
    };
    expect(
      deriveInbox([blockEntry(resource)], ROOT, ROOT, [], [removed]).links
    ).toEqual([]);
    // A stale supplemental copy must not override the updated paginated copy.
    expect(
      deriveInbox([blockEntry(removed)], ROOT, ROOT, [], [resource]).links
    ).toEqual([]);
  });

  it("preserves shared stream and child-author scopes independently of the feed toggle", () => {
    const direct = preview("direct");
    const child = preview("child", {
      author: { kind: "agent", agentId: CHILD },
      threadId: "launch",
    });
    const directed = preview("directed", { toAgentId: CHILD });
    const foreign = preview("foreign", { streamId: "other" });
    const all = [direct, child, directed, foreign];
    expect(deriveInbox([], ROOT, ROOT, [], all, [], false).links).toEqual(
      deriveInbox([], ROOT, ROOT, [], all, [], true).links
    );
    expect(
      deriveInbox([], CHILD, ROOT, [], all).links.map((x) => x.blockId)
    ).toEqual(["directed"]);
    expect(deriveInbox([], ROOT, ROOT, [], all).links).toHaveLength(1); // exact URL dedup
  });

  it("bounds newest resources and never infers preview from a URL", () => {
    const resources = Array.from({ length: 25 }, (_, i) =>
      preview(`p${i}`, {
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
        attachments: [
          {
            type: "preview",
            previewId: `prv_fixture04${i}`,
            port: 3000,
            path: "/",
            runnerLabel: null,
            openUrl: `/api/v1/previews/prv_fixture04${i}/open`,
            url: `https://any-host.test/${i}`,
            title: `Preview ${i}`,
          },
        ],
      })
    );
    const inbox = deriveInbox([], ROOT, ROOT, [], resources);
    expect(inbox.links.map((x) => x.blockId)).toEqual([
      "p24",
      "p23",
      "p22",
      "p21",
      "p20",
      "p19",
      "p18",
      "p17",
    ]);
    const generic = block({
      streamId: ROOT,
      attachments: [{ type: "link", url: "http://192.168.1.2:4321" }],
    });
    expect(deriveInbox([blockEntry(generic)], ROOT, ROOT).links).toEqual([]);
  });
});

describe("managed preview resources", () => {
  const managed = (
    id: string,
    previewId: string,
    minute: number,
    extra: Record<string, unknown> = {}
  ) =>
    block({
      id,
      streamId: ROOT,
      author: { kind: "agent", agentId: ROOT },
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
      attachments: [
        {
          type: "preview",
          previewId,
          port: 3000,
          path: "/",
          runnerLabel: null,
          // Two previews may share a display URL; only the id is identity.
          openUrl: `/api/v1/previews/${previewId}/open`,
          url: "/api/v1/previews/shared/open",
          title: id,
          ...extra,
        },
      ],
    });

  it("dedups by previewId, not by URL", () => {
    const inbox = deriveInbox(
      [],
      ROOT,
      ROOT,
      [],
      [
        managed("newer", "prv_fixture0101", 2),
        managed("older-same", "prv_fixture0101", 1),
        managed("other", "prv_fixture0102", 0, {
          openUrl: "/api/v1/previews/prv_fixture0101/open",
        }),
      ]
    );
    expect(inbox.links.map((link) => [link.blockId, link.previewId])).toEqual([
      ["newer", "prv_fixture0101"],
      ["other", "prv_fixture0102"],
    ]);
  });

  it("drops snapshot-closed and live-closed previews before the resource limit", () => {
    const posts = Array.from({ length: 10 }, (_, i) =>
      managed(`p${i}`, `prv_fixture02${i}0`, i)
    );
    posts.push(
      managed("closed-snapshot", "prv_fixture0299", 20, { status: "closed" })
    );
    const closed = new Set(["prv_fixture0290", "prv_fixture0280"]);
    const inbox = deriveInbox([], ROOT, ROOT, [], posts, [], true, closed);
    expect(inbox.links.map((link) => link.blockId)).toEqual([
      "p7",
      "p6",
      "p5",
      "p4",
      "p3",
      "p2",
      "p1",
      "p0",
    ]);
  });

  it("keeps live-closed preview posts out of the 20-post window", () => {
    // 25 newer posts whose previews this tab knows closed, then one older
    // open preview: the closed ones must not use up the post bound.
    const posts = Array.from({ length: 25 }, (_, i) =>
      managed(
        `closed${i}`,
        `prv_fixture03${String(i).padStart(2, "0")}`,
        100 + i
      )
    );
    posts.push(managed("older-open", "prv_fixture0399", 1));
    const closed = new Set(
      Array.from(
        { length: 25 },
        (_, i) => `prv_fixture03${String(i).padStart(2, "0")}`
      )
    );
    const inbox = deriveInbox([], ROOT, ROOT, [], posts, [], true, closed);
    expect(inbox.links.map((link) => link.blockId)).toEqual(["older-open"]);
  });

  it("keeps a closed preview out after its query is garbage-collected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {}))
    );
    const client = new QueryClient();
    client.setQueryData<Agent[]>(
      ["agents"],
      [{ id: ROOT, parentAgentId: null } as Agent]
    );
    client.setQueryData(["stream", ROOT], {
      pageParams: [undefined],
      pages: [
        {
          entries: [blockEntry(managed("live", "prv_fixture0302", 0))],
          hasMore: false,
          nextCursor: null,
          unreadCount: 0,
        },
      ],
    });
    const { result } = renderHook(() => useInbox(ROOT), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    await act(async () => {
      client.setQueryData(["preview", "prv_fixture0302"], {
        id: "prv_fixture0302",
        status: "open",
      });
      applyPreviewClosed(client, "prv_fixture0302", ROOT);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(result.current.links).toEqual([]);
    // Nothing renders the card now: gcTime drops its query.
    await act(async () => {
      client.removeQueries({ queryKey: ["preview", "prv_fixture0302"] });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(result.current.links).toEqual([]);
    cleanup();
    vi.unstubAllGlobals();
  });

  it("removes a card once the tab learns its preview closed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {}))
    );
    const client = new QueryClient();
    client.setQueryData<Agent[]>(
      ["agents"],
      [{ id: ROOT, parentAgentId: null } as Agent]
    );
    client.setQueryData(["stream", ROOT], {
      pageParams: [undefined],
      pages: [
        {
          entries: [blockEntry(managed("live", "prv_fixture0301", 0))],
          hasMore: false,
          nextCursor: null,
          unreadCount: 0,
        },
      ],
    });
    const { result } = renderHook(() => useInbox(ROOT), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    expect(result.current.links.map((link) => link.previewId)).toEqual([
      "prv_fixture0301",
    ]);
    await act(async () => {
      client.setQueryData(["preview", "prv_fixture0301"], {
        id: "prv_fixture0301",
        status: "closed",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(result.current.links).toEqual([]);
    cleanup();
    vi.unstubAllGlobals();
  });
});

describe("review history merging", () => {
  it("retains more than twelve reviews and uses the newest duplicate state", () => {
    const reviews = Array.from({ length: 30 }, (_, i) =>
      blockEntry(reviewBlock({ id: `review-${i}`, createdAt: at("10:00") }))
    );
    const older = reviews[0]!;
    const updated = {
      ...older,
      block: { ...older.block, text: "Updated", updatedAt: at("12:00") },
    };
    const inbox = deriveInbox([...reviews, updated, older], ROOT, ROOT);
    expect(inbox.reviews).toHaveLength(30);
    expect(inbox.reviews.find((b) => b.id === older.block.id)?.text).toBe(
      "Updated"
    );
    expect(new Set(inbox.reviews.map((b) => b.id)).size).toBe(30);
  });
});
