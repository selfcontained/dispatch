import { UI_STREAM_CONNECTION_QUERY_KEY } from "./use-ui-stream-connection";
// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import type { AgentReviewSummary, StreamFeedResponse } from "@dispatch/shared";
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { waitFor } from "@/test-utils/wait-for";
import { createStore, Provider } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ api: apiMock }));

import { agentDiffQueryKey } from "@/hooks/use-agent-diff";
import { diffStatsQueryKey } from "@/hooks/use-agent-diff-stats";
import type {
  Block,
  StreamEntry,
  StreamThreadResponse,
} from "@dispatch/shared";
import {
  type FeedCache,
  LIVE_HEAD_ROWS,
  RESOURCE_VERSIONS_MAX,
  shareFeedCache,
  streamFeedQueryKey,
  threadQueryKey,
  useStreamFeed,
  useStreamFeedSelect,
} from "@/hooks/use-stream";
import { FILE_ITEM_QUERY_PREFIX } from "@/hooks/use-files";
import { CACHED_RELEASE_INFO_QUERY_KEY } from "@/hooks/use-cached-release-info";
import { MAC_APP_UPDATE_QUERY_KEY } from "@/hooks/use-mac-app-update";
import { useInbox } from "@/hooks/use-inbox";
import {
  AGENT_REVIEWS_QUERY_KEY,
  useAgentReviewSummary,
} from "@/hooks/use-agent-review-summary";
import { AgentReviewIndicator } from "@/components/app/agent-review-indicator";
import { TooltipProvider } from "@/components/ui/tooltip";
import { showWebNotification } from "@/lib/web-notifications";

import {
  type Agent,
  type AuthState,
  type FileItem,
} from "@/components/app/types";

import {
  answered,
  block,
  blockEntry,
  findingBlock,
  findingRecord,
  launchBlock,
  questionBody,
  tasksBody,
  reviewBlock,
  turnEntry,
} from "@/test-utils/blocks";

/**
 * A person's post as a feed row: a row that moves no unread badge. The
 * feed is blocks only.
 */
function personRow(id: string, at: string, text = "x") {
  return blockEntry(
    block({
      id,
      authorKind: "user",
      text,
      delivered: true,
      createdAt: at,
      updatedAt: at,
    })
  );
}

import { applyDiffStateChanged, applyStreamEntry, useSSE } from "./use-sse";

vi.mock("@/lib/web-notifications", () => ({
  showWebNotification: vi.fn(() => false),
}));

function agent(id: string, createdAt = "2026-07-16T12:00:00.000Z"): Agent {
  return { id, createdAt } as Agent;
}

describe("applyDiffStateChanged", () => {
  it("updates pushed stats and invalidates only committed-only stats", () => {
    const queryClient = new QueryClient();
    const includeUncommittedKey = diffStatsQueryKey("agent-1", true);
    const committedOnlyKey = diffStatsQueryKey("agent-1", false);
    const contentKey = [...agentDiffQueryKey("agent-1"), false, true] as const;

    queryClient.setQueryData(includeUncommittedKey, { added: 1, deleted: 1 });
    queryClient.setQueryData(committedOnlyKey, { added: 2, deleted: 2 });
    queryClient.setQueryData(contentKey, { files: [] });
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    const pushedStats = {
      added: 3,
      deleted: 4,
      files: 2,
      computedAt: 123,
    };

    applyDiffStateChanged(queryClient, "agent-1", pushedStats);

    expect(queryClient.getQueryData(includeUncommittedKey)).toEqual(
      pushedStats
    );
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: committedOnlyKey,
      exact: true,
    });
    expect(invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: includeUncommittedKey,
      exact: true,
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: agentDiffQueryKey("agent-1"),
    });
  });
});

describe("applyStreamEntry", () => {
  it.each(["cold", "cached"] as const)(
    "reconciles queued replies and root patches during a %s thread fetch",
    async (mode) => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const root = block({ id: "root" });
      const reply = block({
        id: "reply",
        threadId: root.id,
        authorKind: "user",
        delivered: false,
      });
      const fresh = {
        root: { ...root, text: "updated root" },
        replies: [reply],
      };
      const stale = { root, replies: [] };
      const key = threadQueryKey("agt_1", root.id);
      const unrelated = threadQueryKey("agt_1", "other");
      const otherStream = threadQueryKey("other-stream", root.id);
      client.setQueryData(unrelated, stale);
      client.setQueryData(otherStream, stale);
      if (mode === "cached") client.setQueryData(key, stale);
      let resolve!: (value: StreamThreadResponse) => void;
      const fetch = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<StreamThreadResponse>((done) => {
              resolve = done;
            })
        )
        .mockResolvedValue(fresh);
      const observer = new QueryObserver(client, {
        queryKey: key,
        queryFn: fetch,
      });
      const unsubscribe = observer.subscribe(() => {});
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      const invalidate = vi.spyOn(client, "invalidateQueries");
      applyStreamEntry(client, "agt_1", blockEntry(reply));
      applyStreamEntry(client, "agt_1", blockEntry(fresh.root));
      applyStreamEntry(client, "agt_1", blockEntry(reply));
      resolve(stale);
      await waitFor(() =>
        expect(observer.getCurrentResult().data).toEqual(fresh)
      );
      expect(fetch).toHaveBeenCalledTimes(mode === "cold" ? 2 : 4);
      expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false);
      expect(client.getQueryState(otherStream)?.isInvalidated).toBe(false);
      expect(
        invalidate.mock.calls.every(
          ([filters]) =>
            filters?.exact === true &&
            JSON.stringify(filters.queryKey) === JSON.stringify(key)
        )
      ).toBe(true);
      unsubscribe();
      client.clear();
    }
  );

  it("does not refetch an unobserved cold thread after its pending fetch settles", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = block({ id: "root" });
    const key = threadQueryKey("agt_1", root.id);
    let resolve!: (value: StreamThreadResponse) => void;
    const fetch = vi.fn(
      () =>
        new Promise<StreamThreadResponse>((done) => {
          resolve = done;
        })
    );
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: fetch,
    });
    const unsubscribe = observer.subscribe(() => {});
    applyStreamEntry(client, "agt_1", blockEntry({ ...root, text: "new" }));
    unsubscribe();
    resolve({ root, replies: [] });
    await waitFor(() =>
      expect(client.getQueryState(key)?.fetchStatus).toBe("idle")
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    client.clear();
  });

  const page = (
    entries: StreamFeedResponse["entries"],
    extra: Partial<StreamFeedResponse> = {}
  ): StreamFeedResponse => ({
    entries,
    hasMore: false,
    unreadCount: 0,
    nextCursor: null,
    ...extra,
  });

  beforeEach(() => {
    apiMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  /**
   * Behavioral, not just a spy on `invalidateQueries`: react-query's own
   * `Query#fetch` only cancels-and-restarts an in-flight request when
   * `state.data !== undefined` (see the comment on
   * `invalidateOnceFirstFetchSettles` in use-sse.ts) — with no data yet, an
   * `invalidateQueries` call during the fetch is a no-op for that fetch, it
   * only flags the query stale for whenever it is next *observed*. A test
   * that stops at "was invalidateQueries called" cannot see that gap; this
   * one drives a real, actively-observed `useStreamFeed` through a deferred
   * first fetch and checks the row actually lands in the rendered feed
   * without any remount, refocus, or other externally triggered refetch.
   */
  it("recovers an entry that arrives during the feed's first fetch, once that fetch settles", async () => {
    let resolveFirstFetch: (value: StreamFeedResponse) => void;
    apiMock.mockReturnValueOnce(
      new Promise<StreamFeedResponse>((resolve) => {
        resolveFirstFetch = resolve;
      })
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    // A real, actively-observed query: only an active observer makes
    // `invalidateQueries`'s default `refetchType: "active"` attempt a
    // refetch at all, which is what the follow-up in use-sse.ts relies on.
    const { result } = renderHook(() => useStreamFeed("agent-1"), {
      wrapper,
    });
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(1));
    expect(result.current.isLoading).toBe(true);

    const late = blockEntry(
      block({ id: "late", streamId: "agent-1", authorKind: "agent" })
    );
    // The event lands mid-flight; the in-flight fetch already read the DB
    // without it (or will resolve before the write is visible there).
    applyStreamEntry(queryClient, "agent-1", late);

    // Queued before the first fetch settles: the follow-up refetch can fire
    // as soon as the first one resolves, in the same microtask flush, so
    // this has to be in place before `resolveFirstFetch` runs, not after.
    apiMock.mockResolvedValueOnce(page([late]));

    // The first fetch settles with a snapshot that does not have `late` —
    // exactly the race: its own read missed the row the live event carried.
    resolveFirstFetch!(page([]));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    // The follow-up must have queued a second fetch once the first settled,
    // not left the query merely flagged stale with no request in flight.
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(result.current.entries.map((e) => e.id)).toEqual(["late"])
    );
  });

  /**
   * A busy turn republishes its block on every step. Each one used to
   * cancel and restart the feed's refetch, so with steps faster than a
   * fetch no response ever landed and the person's own post stayed off the
   * feed until the agent went quiet. The fetch in flight must finish, and
   * the burst must cost one throttled follow-up, not one fetch per step.
   */
  it("lets a refetch finish while a busy turn publishes, then refetches once", async () => {
    apiMock.mockResolvedValueOnce(page([]));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useStreamFeed("agent-busy"), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let resolveRefetch!: (value: StreamFeedResponse) => void;
    apiMock.mockReturnValueOnce(
      new Promise<StreamFeedResponse>((resolve) => {
        resolveRefetch = resolve;
      })
    );
    void queryClient.refetchQueries({
      queryKey: streamFeedQueryKey("agent-busy"),
      exact: true,
    });
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2));

    const post = blockEntry(
      block({ id: "post", streamId: "agent-busy", authorKind: "user" })
    );
    const turn = (step: number) =>
      blockEntry(
        block({
          id: "turn",
          streamId: "agent-busy",
          authorKind: "agent",
          text: `step ${step}`,
          updatedAt: `2026-11-12T00:00:0${step}.000Z`,
        })
      );
    applyStreamEntry(queryClient, "agent-busy", turn(1));
    applyStreamEntry(queryClient, "agent-busy", post);
    for (let step = 2; step < 8; step += 1)
      applyStreamEntry(queryClient, "agent-busy", turn(step));
    // Nothing cancelled or restarted the fetch in flight.
    expect(apiMock).toHaveBeenCalledTimes(2);

    apiMock.mockResolvedValue(page([post, turn(7)]));
    // The snapshot in flight predates the entries.
    resolveRefetch(page([]));
    await waitFor(
      () =>
        expect(result.current.entries.map((e) => e.id)).toEqual([
          "post",
          "turn",
        ]),
      { timeout: 3_000 }
    );
    expect(apiMock).toHaveBeenCalledTimes(3);
  });

  it("drops a scheduled follow-up for a feed removed before it runs", async () => {
    apiMock.mockResolvedValueOnce(page([]));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const key = streamFeedQueryKey("agent-gone");
    const { result, unmount } = renderHook(() => useStreamFeed("agent-gone"), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    let resolveRefetch!: (value: StreamFeedResponse) => void;
    apiMock.mockReturnValueOnce(
      new Promise<StreamFeedResponse>((resolve) => {
        resolveRefetch = resolve;
      })
    );
    void queryClient.refetchQueries({ queryKey: key, exact: true });
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2));
    applyStreamEntry(
      queryClient,
      "agent-gone",
      blockEntry(block({ id: "late", streamId: "agent-gone" }))
    );
    unmount();
    queryClient.removeQueries({ queryKey: key, exact: true });
    resolveRefetch(page([]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(apiMock).toHaveBeenCalledTimes(2);
    expect(
      queryClient.getQueryCache().find({ queryKey: key, exact: true })
    ).toBeUndefined();
  });

  it("recovers a threaded checklist arriving during the first collection fetch, and refetch replaces progress", async () => {
    let resolveFirst!: (value: StreamFeedResponse) => void;
    apiMock.mockReturnValueOnce(
      new Promise<StreamFeedResponse>((resolve) => {
        resolveFirst = resolve;
      })
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(
      () =>
        useStreamFeedSelect("agt_1", (_entries, across) => across.checklists),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      }
    );
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(1));
    const plan = block({
      id: "thread-plan",
      streamId: "agt_1",
      threadId: "host",
      body: tasksBody([{ id: "one", text: "Build" }], {
        items: { one: "now" },
      }),
    });
    applyStreamEntry(
      client,
      "agt_1",
      blockEntry({ ...plan, state: { items: {} } } as Block)
    );
    applyStreamEntry(client, "agt_1", blockEntry(plan));
    apiMock.mockResolvedValueOnce({ ...page([]), checklists: [plan] });
    resolveFirst({ ...page([]), checklists: [] });
    await waitFor(() => expect(result.current.data).toEqual([plan]));
    expect(apiMock).toHaveBeenCalledTimes(2);
    const done = {
      ...plan,
      state: { items: { one: "done" as const } },
      updatedAt: "2026-10-01T00:00:00.000Z",
    } as Block;
    apiMock.mockResolvedValueOnce({ ...page([]), checklists: [done] });
    await act(async () => {
      await client.invalidateQueries({ queryKey: streamFeedQueryKey("agt_1") });
    });
    await waitFor(() => expect(result.current.data).toEqual([done]));
  });

  it("keeps a threaded checklist update when an older refetch is in flight", async () => {
    const plan = block({
      id: "refetch-plan",
      streamId: "agt_1",
      threadId: "host",
      body: tasksBody([{ id: "one", text: "Build" }]),
    });
    apiMock.mockResolvedValueOnce(page([], { checklists: [plan] }));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const key = streamFeedQueryKey("agt_1");
    const { result } = renderHook(
      () =>
        useStreamFeedSelect("agt_1", (_entries, across) => across.checklists),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      }
    );
    await waitFor(() => expect(result.current.data).toEqual([plan]));
    let resolveStale!: (value: StreamFeedResponse) => void;
    apiMock.mockReturnValueOnce(
      new Promise<StreamFeedResponse>((resolve) => {
        resolveStale = resolve;
      })
    );
    void client.refetchQueries({ queryKey: key, exact: true });
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2));
    const done = {
      ...plan,
      state: { items: { one: "done" as const } },
      updatedAt: "2026-10-04T00:00:00.000Z",
    } as Block;
    apiMock.mockResolvedValueOnce(page([], { checklists: [done] }));
    act(() => applyStreamEntry(client, "agt_1", blockEntry(done)));
    await waitFor(() => expect(result.current.data).toEqual([done]));
    await act(async () => resolveStale(page([], { checklists: [plan] })));
    expect(result.current.data).toEqual([done]);
  });

  it("does nothing for an agent with no mounted feed query", () => {
    const queryClient = new QueryClient();
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");

    applyStreamEntry(
      queryClient,
      "agent-1",
      blockEntry(block({ streamId: "agent-1", authorKind: "agent" }))
    );

    expect(invalidateQueries).not.toHaveBeenCalled();
  });
});

/**
 * Minimal EventSource stand-in. Real EventSource only auto-reconnects after
 * transient failures, so the tests drive `readyState` explicitly to
 * distinguish "browser is retrying" (CONNECTING) from "browser gave up"
 * (CLOSED) — the latter is the case the hook has to recover from itself.
 */
class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readyState = FakeEventSource.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }

  /**
   * Simulate the connection establishing. Fires on the browser's own internal
   * retries too, which is what separates connection age from instance age.
   */
  open(): void {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.(new Event("open"));
  }

  /** Simulate the server delivering an event (the hook's success signal). */
  emit(payload: unknown): void {
    this.readyState = FakeEventSource.OPEN;
    this.onmessage?.(
      new MessageEvent("message", { data: JSON.stringify(payload) })
    );
  }

  /** Simulate a failure; `fatal` mirrors a non-200 / bad-content-type response. */
  fail(fatal: boolean): void {
    this.readyState = fatal
      ? FakeEventSource.CLOSED
      : FakeEventSource.CONNECTING;
    this.onerror?.(new Event("error"));
  }
}

describe("review summary first fetch", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    apiMock.mockReset();
  });

  it("refreshes Inbox after an event during first fetch, retains pages and catches up on reconnect", async () => {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    let resolveFirst!: (value: StreamFeedResponse) => void;
    const empty = {
      entries: [],
      hasMore: false,
      nextCursor: null,
      unreadCount: 0,
    };
    let current = reviewBlock({ id: "new-review", streamId: "parent" });
    let headReads = 0;
    apiMock.mockImplementation((url: string) => {
      if (!url.includes("reviewsOnly")) return Promise.resolve(empty);
      if (url.includes("cursor="))
        return Promise.resolve({
          ...empty,
          entries: [
            blockEntry(
              reviewBlock({
                id: "archived-review",
                author: { kind: "agent", agentId: "archived" },
              })
            ),
          ],
          agentNames: { archived: "Archived reviewer" },
        });
      if (++headReads === 1)
        return new Promise<StreamFeedResponse>((resolve) => {
          resolveFirst = resolve;
        });
      return Promise.resolve({
        ...empty,
        entries: [blockEntry(current)],
        nextCursor: "older",
        hasMore: true,
      });
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(
      () => {
        useSSE("authenticated");
        return useInbox("parent");
      },
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client: queryClient }, children),
      }
    );
    await waitFor(() => expect(headReads).toBe(1));
    act(() =>
      FakeEventSource.instances[0].emit({
        type: "stream.entry",
        agentId: "parent",
        entry: blockEntry(current),
      })
    );
    await act(async () => resolveFirst(empty));
    await waitFor(() =>
      expect(result.current.reviews.map((r) => r.id)).toEqual(["new-review"])
    );
    act(() => result.current.loadOlderReviews?.());
    await waitFor(() => expect(result.current.reviews).toHaveLength(2));
    current = {
      ...current,
      text: "missed while disconnected",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    act(() =>
      FakeEventSource.instances[0].emit({ type: "snapshot", agents: [] })
    );
    await waitFor(() =>
      expect(
        result.current.reviews.find((r) => r.id === "new-review")?.text
      ).toBe("missed while disconnected")
    );
    expect(result.current.reviews.map((r) => r.id)).toContain(
      "archived-review"
    );
    expect(result.current.agentNames.archived).toBe("Archived reviewer");
    queryClient.clear();
  });

  it("shows a review arriving during the first fetch without remounting", async () => {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    apiMock.mockReset();
    let resolveFirstFetch!: (value: AgentReviewSummary) => void;
    apiMock.mockReturnValueOnce(
      new Promise<AgentReviewSummary>((resolve) => {
        resolveFirstFetch = resolve;
      })
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    function ReviewRow() {
      useSSE("authenticated");
      const summary = useAgentReviewSummary();
      const review = summary.data?.agents["reviewer"];
      return review
        ? createElement(AgentReviewIndicator, {
            agentId: "reviewer",
            pendingLabel: "Review in progress",
            review,
            isLoading: summary.isLoading,
            isError: summary.isError,
          })
        : null;
    }
    render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TooltipProvider, null, createElement(ReviewRow))
      )
    );
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("agent-review-indicator-reviewer")).toBeNull();
    const event = {
      type: "stream.entry",
      agentId: "parent",
      entry: blockEntry(
        reviewBlock({
          streamId: "parent",
          author: { kind: "agent", agentId: "reviewer" },
        })
      ),
    };
    // A burst during the same first fetch must schedule only one follow-up.
    act(() => {
      FakeEventSource.instances[0].emit(event);
      FakeEventSource.instances[0].emit(event);
    });
    apiMock.mockResolvedValueOnce({
      agents: {
        reviewer: {
          streamId: "parent",
          threadId: "review-thread",
          status: "resolved",
          openFindings: 0,
          findingCount: 0,
          reviewId: "review",
          toAgentId: "parent",
          createdAt: "2026-01-01T00:00:00.000Z",
          archived: false,
        },
      },
    } satisfies AgentReviewSummary);
    await act(async () => resolveFirstFetch({ agents: {} }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        screen
          .getByTestId("agent-review-indicator-reviewer")
          .getAttribute("data-review-status")
      ).toBe("resolved")
    );
  });
});

describe("useSSE reconnect", () => {
  let hiddenValue = false;

  function renderSSE(authState: AuthState = "authenticated") {
    const queryClient = new QueryClient();
    const utils = renderHook(() => useSSE(authState), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
    return { ...utils, queryClient };
  }

  it("reports transport loss and recovery independently of cached update data", () => {
    const { queryClient } = renderSSE();
    const source = FakeEventSource.instances[0]!;
    act(() => source.open());
    expect(queryClient.getQueryData(UI_STREAM_CONNECTION_QUERY_KEY)).toBe(
      "connected"
    );
    act(() => source.fail(false));
    expect(queryClient.getQueryData(UI_STREAM_CONNECTION_QUERY_KEY)).toBe(
      "disconnected"
    );
    act(() => source.emit({ type: "heartbeat" }));
    expect(queryClient.getQueryData(UI_STREAM_CONNECTION_QUERY_KEY)).toBe(
      "connected"
    );
  });

  /** Flip tab visibility the way a browser does — state change then event. */
  function setHidden(value: boolean) {
    hiddenValue = value;
    document.dispatchEvent(new Event("visibilitychange"));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    hiddenValue = false;
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hiddenValue);
  });

  afterEach(() => {
    // This config sets neither `globals: true` nor `setupFiles`, so React
    // Testing Library's auto-cleanup never registers — without an explicit
    // call, every hook stays mounted (listeners and all) for the rest of the
    // file and a leaked instance answers the next test's document events.
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("recovers a silent OPEN stream and applies idle prompt delivery, pickup and reply live", () => {
    const { queryClient } = renderSSE();
    const post = block({
      id: "idle-post",
      authorKind: "user",
      delivered: null,
    });
    const key = streamFeedQueryKey("agt_1");
    queryClient.setQueryData(key, {
      pageParams: [undefined],
      pages: [
        {
          entries: [blockEntry(post)],
          hasMore: false,
          nextCursor: null,
          unreadCount: 0,
        },
      ],
    });
    const stalled = FakeEventSource.instances[0];
    act(() => stalled.emit({ type: "snapshot", agents: [] }));
    // WebKit can leave the socket OPEN across sleep/network changes without error.
    act(() => void vi.advanceTimersByTime(60_000));
    expect(stalled.readyState).toBe(FakeEventSource.CLOSED);
    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(2);
    const recovered = FakeEventSource.instances[1];
    const emit = (entry: StreamEntry) =>
      act(() =>
        recovered.emit({ type: "stream.entry", agentId: "agt_1", entry })
      );
    // The reconnect snapshot reconciles missed data; subsequent events patch live.
    act(() => recovered.emit({ type: "snapshot", agents: [] }));
    emit(
      blockEntry(
        block({
          id: "idle-turn",
          text: "",
          delivered: null,
          createdAt: "2026-09-02T10:00:01.000Z",
        })
      )
    );
    const receipt = {
      deliveredAt: "2026-09-02T10:00:01.000Z",
      mode: "prompt" as const,
      pickedUpAt: null,
    };
    emit(
      blockEntry({
        ...post,
        delivered: true,
        delivery: [{ agentId: "agt_1", state: "delivered", receipt }],
      })
    ); // prompt_delivered
    emit(
      blockEntry({
        ...post,
        delivered: true,
        delivery: [
          {
            agentId: "agt_1",
            state: "delivered",
            receipt: { ...receipt, pickedUpAt: "2026-09-02T10:00:01.030Z" },
          },
        ],
      })
    ); // steering_picked_up
    emit(
      blockEntry(
        block({
          id: "idle-reply",
          text: "Live reply",
          createdAt: "2026-09-02T10:00:02.000Z",
        })
      )
    );
    const rows = queryClient.getQueryData<FeedCache>(key)!.pages[0].entries;
    expect(
      rows.find((row) => row.id === post.id)?.block.delivery?.[0]
    ).toMatchObject({
      state: "delivered",
      receipt: { mode: "prompt", pickedUpAt: "2026-09-02T10:00:01.030Z" },
    });
    expect(rows.find((row) => row.id === "idle-reply")?.block.text).toBe(
      "Live reply"
    );
  });

  it("keeps an idle connection alive on observable heartbeats and cancels the watchdog when hidden", () => {
    renderSSE();
    for (let i = 0; i < 6; i++) {
      act(() => void vi.advanceTimersByTime(20_000));
      act(() => FakeEventSource.instances[0].emit({ type: "heartbeat" }));
    }
    expect(FakeEventSource.instances).toHaveLength(1);
    setHidden(true);
    act(() => void vi.advanceTimersByTime(120_000));
    expect(FakeEventSource.instances).toHaveLength(1);
    setHidden(false);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it.each(["visibilitychange", "pageshow"])(
    "catches up on %s without waiting for an SSE snapshot",
    (event) => {
      const { queryClient } = renderSSE();
      const key = streamFeedQueryKey("agt_1");
      queryClient.setQueryData(key, { entries: ["stale"] });
      const old = FakeEventSource.instances[0];
      if (event === "visibilitychange") {
        setHidden(true);
        setHidden(false);
      } else {
        act(() =>
          window.dispatchEvent(
            new PageTransitionEvent("pageshow", { persisted: true })
          )
        );
      }
      expect(old.readyState).toBe(FakeEventSource.CLOSED);
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    }
  );

  it("reopens the stream after a fatal error the browser will not retry", () => {
    renderSSE();
    expect(FakeEventSource.instances).toHaveLength(1);

    act(() => FakeEventSource.instances[0].fail(true));
    // Nothing yet — the retry is scheduled, not immediate.
    expect(FakeEventSource.instances).toHaveLength(1);

    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("refetches every mounted chat feed when a reconnect snapshot lands", () => {
    // `stream.changed` is not replayed: a message written while the stream was
    // down only reaches an open Chat tab if the reconnect snapshot refetches
    // the feed itself, not just the sidebar's unread summary.
    const { queryClient } = renderSSE();
    queryClient.setQueryData(["stream", "agt_1"], { entries: ["stale"] });
    queryClient.setQueryData(["stream", "agt_2"], { entries: ["stale"] });
    expect(queryClient.getQueryState(["stream", "agt_1"])?.isInvalidated).toBe(
      false
    );

    // The server restarts; the message lands in the DB during the gap.
    act(() => FakeEventSource.instances[0].fail(true));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(2);

    // Fresh connection, connect-time snapshot, no stream.changed replay.
    act(() =>
      FakeEventSource.instances[1].emit({ type: "snapshot", agents: [] })
    );

    expect(queryClient.getQueryState(["stream", "agt_1"])?.isInvalidated).toBe(
      true
    );
    expect(queryClient.getQueryState(["stream", "agt_2"])?.isInvalidated).toBe(
      true
    );
  });

  it("leaves transient errors to the browser's own retry", () => {
    renderSSE();

    act(() => FakeEventSource.instances[0].fail(false));
    act(() => void vi.advanceTimersByTime(60_000));

    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("backs off exponentially while reconnects keep failing", () => {
    renderSSE();

    act(() => FakeEventSource.instances[0].fail(true));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(2);

    act(() => FakeEventSource.instances[1].fail(true));
    act(() => void vi.advanceTimersByTime(1_000));
    // Second delay is 2s, so 1s is not enough.
    expect(FakeEventSource.instances).toHaveLength(2);

    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(3);
  });

  it("resets the backoff once a connection has delivered and stayed up", () => {
    renderSSE();

    act(() => FakeEventSource.instances[0].fail(true));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(2);

    // The reconnect holds long enough to count as healthy, then delivers.
    act(() => void vi.advanceTimersByTime(10_000));
    act(() =>
      FakeEventSource.instances[1].emit({ type: "snapshot", agents: [] })
    );

    // Backoff is back at the floor, so 1s is enough for the next retry.
    act(() => FakeEventSource.instances[1].fail(true));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(3);
  });

  it("keeps backing off when a flapping server delivers only on connect", () => {
    // The server writes a snapshot the instant it accepts the connection, so a
    // short-lived connect delivers an event without ever being healthy. That
    // must not clear the backoff, or a flapping server pins us at the floor.
    renderSSE();

    act(() => FakeEventSource.instances[0].fail(true));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(2);

    // Snapshot lands immediately on connect, then the stream dies right away.
    act(() =>
      FakeEventSource.instances[1].emit({ type: "snapshot", agents: [] })
    );
    act(() => FakeEventSource.instances[1].fail(true));

    // The delay kept doubling: 2s, so 1s must not be enough.
    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(2);

    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(3);
  });

  it("measures connection age, not instance age, across an internal retry", () => {
    // The browser reconnects transiently under the *same* instance without
    // re-running openSSE. A snapshot from that fresh connection must not clear
    // the backoff just because the instance itself is old.
    renderSSE();

    act(() => FakeEventSource.instances[0].fail(true));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(2);

    const instance = FakeEventSource.instances[1];
    act(() => instance.open());
    act(() => void vi.advanceTimersByTime(10_000));

    // Transient drop, then the browser re-establishes on its own and the
    // server's connect-time snapshot lands on a seconds-old connection.
    act(() => instance.fail(false));
    act(() => instance.open());
    act(() => instance.emit({ type: "snapshot", agents: [] }));

    // Backoff must still be elevated: 2s, so 1s is not enough.
    act(() => instance.fail(true));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(2);

    act(() => void vi.advanceTimersByTime(1_000));
    expect(FakeEventSource.instances).toHaveLength(3);
  });

  it("recovers when the tab is hidden while a retry is pending", () => {
    renderSSE();

    act(() => FakeEventSource.instances[0].fail(true));
    act(() => setHidden(true));

    // Hiding cancels the pending retry, so nothing reconnects behind the
    // user's back — the timer's own `document.hidden` guard never gets to run.
    act(() => void vi.advanceTimersByTime(60_000));
    expect(FakeEventSource.instances).toHaveLength(1);

    // Foregrounding is the escape hatch: reopen at once, and only once.
    act(() => setHidden(false));
    expect(FakeEventSource.instances).toHaveLength(2);
    act(() => void vi.advanceTimersByTime(60_000));
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("stops retrying after unmount", () => {
    const { unmount } = renderSSE();

    act(() => FakeEventSource.instances[0].fail(true));
    unmount();
    act(() => void vi.advanceTimersByTime(60_000));

    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("does not open a stream until the session is authenticated", () => {
    // The stream is credentialed; opening it before login just earns a 401
    // that the fatal-error path would then retry against forever.
    const { rerender } = renderHook(
      ({ authState }: { authState: AuthState }) => useSSE(authState),
      {
        initialProps: { authState: "loading" as AuthState },
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(
            QueryClientProvider,
            { client: new QueryClient() },
            children
          ),
      }
    );
    expect(FakeEventSource.instances).toHaveLength(0);

    act(() => void vi.advanceTimersByTime(60_000));
    expect(FakeEventSource.instances).toHaveLength(0);

    // Foregrounding is the one path that opens a stream without re-running the
    // effect, so it has to re-check auth rather than assume it.
    act(() => setHidden(true));
    act(() => setHidden(false));
    expect(FakeEventSource.instances).toHaveLength(0);

    rerender({ authState: "authenticated" as AuthState });
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("does not open a stream while the tab starts hidden", () => {
    hiddenValue = true;
    renderSSE();

    expect(FakeEventSource.instances).toHaveLength(0);

    act(() => setHidden(false));
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});

/**
 * The message handler is the wiring hub for the whole realtime UI: every
 * server push lands here and is translated into a specific cache mutation or
 * invalidation. Drive the real hook through the fake stream rather than
 * calling helpers directly, so the routing itself — which payload reaches
 * which key — is what gets pinned.
 */
describe("useSSE message handling", () => {
  function renderMessages() {
    const queryClient = new QueryClient();
    const jotaiStore = createStore();
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    const removeQueries = vi.spyOn(queryClient, "removeQueries");

    const utils = renderHook(() => useSSE("authenticated"), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(
          Provider,
          { store: jotaiStore },
          createElement(QueryClientProvider, { client: queryClient }, children)
        ),
    });

    const source = FakeEventSource.instances[0]!;
    const emit = (payload: unknown) => act(() => source.emit(payload));
    /** Push a raw (possibly unparseable) frame the way the server would. */
    const emitRaw = (data: string) =>
      act(() => {
        source.onmessage?.(new MessageEvent("message", { data }));
      });

    return {
      queryClient,
      jotaiStore,
      invalidateQueries,
      removeQueries,
      emit,
      emitRaw,
      ...utils,
    };
  }

  /** Every queryKey passed to invalidateQueries, in call order. */
  function invalidatedKeys(spy: { mock: { calls: unknown[][] } }): unknown[] {
    return spy.mock.calls
      .map(
        ([filters]) => (filters as { queryKey?: unknown } | undefined)?.queryKey
      )
      .filter((key) => key !== undefined);
  }

  /**
   * Assert exactly this set of keys was invalidated — nothing missing, nothing
   * extra — without pinning the order. Within a single event the order the
   * branch happens to issue its invalidations in is not a contract, so
   * reordering them should stay a behavior-neutral refactor.
   */
  function expectInvalidatedSet(
    spy: { mock: { calls: unknown[][] } },
    expected: unknown[]
  ): void {
    const keys = invalidatedKeys(spy);
    expect(keys).toHaveLength(expected.length);
    expect(keys).toEqual(expect.arrayContaining(expected));
  }

  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    fetchMock = vi.fn(() => Promise.resolve({} as Response));
    vi.stubGlobal("fetch", fetchMock);
    // vitest's restoreAllMocks only resets vi.spyOn spies, so a module-factory
    // vi.fn() keeps its call history and implementation across tests unless it
    // is reset explicitly here.
    vi.mocked(showWebNotification).mockReset();
    vi.mocked(showWebNotification).mockReturnValue(false);
  });

  afterEach(() => {
    // This config sets neither `globals: true` nor `setupFiles`, so RTL's
    // auto-cleanup never registers — see the note in the reconnect suite.
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("refreshes Inbox reviews for reviews, findings, launch cards, stream changes and reconnect", () => {
    const { queryClient, emit } = renderMessages();
    const key = ["inbox-reviews", "agt_1"];
    const other = ["inbox-reviews", "agt_2"];
    const review = reviewBlock({ streamId: "agt_1" });
    const entries = [
      blockEntry(review),
      ...(["fixed", "dismissed", "open"] as const).map((status) =>
        blockEntry(
          findingBlock(
            "finding",
            { severity: "major", title: "Finding", body: "Details" },
            { reviewId: review.id, record: findingRecord(status) }
          )
        )
      ),
      blockEntry(launchBlock({ streamId: "agt_1", blocks: [review] })),
    ];
    for (const entry of entries) {
      queryClient.setQueryData(key, { pages: [] });
      queryClient.setQueryData(other, { pages: [] });
      emit({ type: "stream.entry", agentId: "agt_1", entry });
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false);
    }
    queryClient.setQueryData(key, { pages: [] });
    emit({ type: "stream.changed", agentId: "agt_1" });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    queryClient.setQueryData(key, { pages: [] });
    emit({
      type: "stream.entry",
      agentId: "agt_1",
      entry: personRow("chat", "2026-09-02T10:00:00.000Z"),
    });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    emit({ type: "snapshot", agents: [] });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(other)?.isInvalidated).toBe(true);
  });

  it("refreshes the recipient Inbox for reviews and finding changes in a reviewer's home", () => {
    const { queryClient, emit } = renderMessages();
    const review = reviewBlock({ streamId: "reviewer", toAgentId: "parent" });
    const entries = [
      blockEntry(review),
      ...(["fixed", "dismissed", "open"] as const).map((status) =>
        blockEntry(
          findingBlock(
            "finding",
            { severity: "major", title: "Finding", body: "Details" },
            {
              streamId: "reviewer",
              toAgentId: "parent",
              reviewId: review.id,
              record: findingRecord(status),
            }
          )
        )
      ),
      blockEntry(launchBlock({ streamId: "host", blocks: [review] })),
    ];
    for (const entry of entries) {
      for (const root of ["reviewer", "parent", "unrelated"])
        queryClient.setQueryData(["inbox-reviews", root], { pages: [] });
      emit({ type: "stream.entry", agentId: "reviewer", entry });
      expect(
        queryClient.getQueryState(["inbox-reviews", "reviewer"])?.isInvalidated
      ).toBe(true);
      expect(
        queryClient.getQueryState(["inbox-reviews", "parent"])?.isInvalidated
      ).toBe(true);
      expect(
        queryClient.getQueryState(["inbox-reviews", "unrelated"])?.isInvalidated
      ).toBe(false);
    }
    queryClient.setQueryData(["inbox-reviews", "parent"], { pages: [] });
    emit({ type: "stream.changed", agentId: "reviewer" });
    expect(
      queryClient.getQueryState(["inbox-reviews", "parent"])?.isInvalidated
    ).toBe(true);
  });

  it("replaces the agent list from a snapshot in created-at order", () => {
    const { queryClient, emit } = renderMessages();
    queryClient.setQueryData<Agent[]>(["agents"], [agent("stale")]);

    emit({
      type: "snapshot",
      agents: [
        agent("older", "2026-07-16T10:00:00.000Z"),
        agent("newer", "2026-07-16T14:00:00.000Z"),
      ],
    });

    expect(
      queryClient.getQueryData<Agent[]>(["agents"])?.map((a) => a.id)
    ).toEqual(["newer", "older"]);
  });

  it("cancels an in-flight initial agents GET so it cannot overwrite a newer SSE snapshot", async () => {
    const { queryClient, emit } = renderMessages();
    let resolveInitialFetch!: (value: Agent[]) => void;
    const fetchAgents = vi.fn(
      () =>
        new Promise<Agent[]>((resolve) => {
          resolveInitialFetch = resolve;
        })
    );
    const observer = new QueryObserver<Agent[]>(queryClient, {
      queryKey: ["agents"],
      queryFn: fetchAgents,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await waitFor(() => expect(fetchAgents).toHaveBeenCalledTimes(1));

      const creating: Agent = {
        ...agent("agt-starting"),
        status: "creating",
        activity: "starting",
      };
      const running: Agent = {
        ...agent("agt-starting"),
        status: "running",
        activity: "idle",
      };

      // The SSE snapshot lands with the agent already running while the
      // earlier GET /api/v1/agents (which read `creating`) is still settling.
      emit({ type: "snapshot", agents: [running] });
      expect(queryClient.getQueryData<Agent[]>(["agents"])).toEqual([running]);

      await act(async () => {
        resolveInitialFetch([creating]);
        await Promise.resolve();
      });

      expect(queryClient.getQueryData<Agent[]>(["agents"])).toEqual([running]);
      expect(observer.getCurrentResult().status).toBe("success");
      expect(observer.getCurrentResult().isError).toBe(false);
      expect(fetchAgents).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it("recovers an agent.upsert that lands during the initial agents GET", async () => {
    const { queryClient, emit } = renderMessages();
    let resolveFirstFetch!: (value: Agent[]) => void;
    const fetchAgents = vi.fn(
      () =>
        new Promise<Agent[]>((resolve) => {
          resolveFirstFetch = resolve;
        })
    );
    const observer = new QueryObserver<Agent[]>(queryClient, {
      queryKey: ["agents"],
      queryFn: fetchAgents,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await waitFor(() => expect(fetchAgents).toHaveBeenCalledTimes(1));

      const creating: Agent = {
        ...agent("agt-starting"),
        status: "creating",
        activity: "starting",
      };
      const running: Agent = {
        ...agent("agt-starting"),
        status: "running",
        activity: "idle",
      };

      emit({ type: "agent.upsert", agent: running });
      // Still does not seed a cold cache from a partial delta.
      expect(queryClient.getQueryData(["agents"])).toBeUndefined();

      fetchAgents.mockResolvedValueOnce([running]);
      await act(async () => {
        resolveFirstFetch([creating]);
      });

      await waitFor(() =>
        expect(queryClient.getQueryData<Agent[]>(["agents"])).toEqual([running])
      );
      expect(fetchAgents).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("prevents an in-flight agents refetch from overwriting a concurrent agent.upsert or agent.deleted", async () => {
    const { queryClient, emit } = renderMessages();
    const creating: Agent = {
      ...agent("agt-starting"),
      status: "creating",
      activity: "starting",
    };
    const running: Agent = {
      ...agent("agt-starting"),
      status: "running",
      activity: "idle",
    };
    const keep = agent("keep");
    queryClient.setQueryData<Agent[]>(["agents"], [creating, keep]);

    let resolveStaleRefetch!: (value: Agent[]) => void;
    let resolveFreshRefetch!: (value: Agent[]) => void;
    const fetchAgents = vi
      .fn<() => Promise<Agent[]>>()
      .mockImplementationOnce(
        () =>
          new Promise<Agent[]>((resolve) => {
            resolveStaleRefetch = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Agent[]>((resolve) => {
            resolveFreshRefetch = resolve;
          })
      );

    const observer = new QueryObserver<Agent[]>(queryClient, {
      queryKey: ["agents"],
      queryFn: fetchAgents,
      retry: false,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      void queryClient.refetchQueries({ queryKey: ["agents"], exact: true });
      await waitFor(() => expect(fetchAgents).toHaveBeenCalledTimes(1));

      emit({ type: "agent.upsert", agent: running });
      await waitFor(() => expect(fetchAgents).toHaveBeenCalledTimes(2));

      // The cancelled stale refetch resolves with old data; it must be ignored.
      await act(async () => {
        resolveStaleRefetch([creating, keep]);
        await Promise.resolve();
      });
      expect(
        queryClient
          .getQueryData<Agent[]>(["agents"])
          ?.find((a) => a.id === "agt-starting")?.status
      ).toBe("running");

      await act(async () => {
        resolveFreshRefetch([running, keep]);
      });
      await waitFor(() =>
        expect(queryClient.getQueryState(["agents"])?.fetchStatus).toBe("idle")
      );

      // Same race for agent.deleted during an in-flight refetch.
      let resolveDeleteStale!: (value: Agent[]) => void;
      let resolveDeleteFresh!: (value: Agent[]) => void;
      fetchAgents
        .mockImplementationOnce(
          () =>
            new Promise<Agent[]>((resolve) => {
              resolveDeleteStale = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise<Agent[]>((resolve) => {
              resolveDeleteFresh = resolve;
            })
        );

      void queryClient.refetchQueries({ queryKey: ["agents"], exact: true });
      await waitFor(() => expect(fetchAgents).toHaveBeenCalledTimes(3));

      emit({ type: "agent.deleted", agentId: "agt-starting" });
      await waitFor(() => expect(fetchAgents).toHaveBeenCalledTimes(4));

      await act(async () => {
        resolveDeleteStale([running, keep]);
        await Promise.resolve();
      });
      expect(
        queryClient.getQueryData<Agent[]>(["agents"])?.map((a) => a.id)
      ).toEqual(["keep"]);

      await act(async () => {
        resolveDeleteFresh([keep]);
      });
      expect(
        queryClient.getQueryData<Agent[]>(["agents"])?.map((a) => a.id)
      ).toEqual(["keep"]);
    } finally {
      unsubscribe();
    }
  });

  it("refreshes only the changed session's Files and Changes queries", () => {
    const { emit, invalidateQueries } = renderMessages();
    emit({ type: "agent.checkout_changed", agentId: "author" });
    expectInvalidatedSet(invalidateQueries, [
      ["workspace-files", "author"],
      ["agent-diff-content", "author"],
      ["agent-diff-file", "author"],
      ["agent-diff", "author"],
    ]);
  });
  it("refetches the state a snapshot does not carry", () => {
    // The snapshot payload only carries agents. Everything else the UI holds
    // could have changed during the gap.
    const { emit, invalidateQueries } = renderMessages();

    emit({ type: "snapshot", agents: [] });

    expectInvalidatedSet(invalidateQueries, [
      ["history"],
      ["workspace-files"],
      ["agent-diff-content"],
      ["agent-diff-file"],
      ["agent-diff"],
      ["message-metadata"],
      ["routing-pending"],
      ["routing-experiment-settings"],
      ["agent-turn-label"],
      ["scheduled-messages-upcoming"],
      ["agent-pull-requests"],
      ["agent-preview"],
      ["preview"],
      ["preview-session"],
      ["jobs"],
      ["templates"],
      ["projects"],
      ["brain"],
      ["tasks"],
      ["agent-models"],
      ["agent-identity"],
      ["codex-auto-reset"],
      CACHED_RELEASE_INFO_QUERY_KEY,
      MAC_APP_UPDATE_QUERY_KEY,
      ["release", "app-version"],
      ["chat-unread"],
      ["agent-reviews"],
      ["stream"],
    ]);
  });

  it("stores engine_action.changed in query cache and refreshes runner queries on completion", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    emit({
      type: "engine_action.changed",
      runnerId: "rnr-1",
      engine: "claude",
      action: "plugin_install",
      phase: "running",
      label: "Installing plugin…",
    });
    expect(
      queryClient.getQueryData(["engine-action", "rnr-1", "claude", "plugin"])
    ).toMatchObject({ phase: "running", label: "Installing plugin…" });
    expect(invalidateQueries).not.toHaveBeenCalled();

    emit({
      type: "engine_action.changed",
      runnerId: "rnr-1",
      engine: "claude",
      action: "plugin_install",
      phase: "done",
      label: "Plugin installed",
    });
    expect(
      queryClient.getQueryData(["engine-action", "rnr-1", "claude", "plugin"])
    ).toMatchObject({ phase: "done", label: "Plugin installed" });
    expect(invalidatedKeys(invalidateQueries)).toEqual(
      expect.arrayContaining([
        ["engine-status", "runnerId=rnr-1"],
        ["runner-engines", "runner:rnr-1"],
        ["plugin", "status", "runnerId=rnr-1"],
      ])
    );
  });

  it("refreshes the shared upcoming summary and the agent schedule list on schedule entries", () => {
    const { emit, invalidateQueries } = renderMessages();
    const entry = personRow("schedule-card", "2026-07-16T12:00:00.000Z");
    if (entry.type !== "block" || entry.block.kind !== "text")
      throw new Error("Expected text block");
    entry.block.data = { scheduledMessageId: "schedule-id" };
    emit({ type: "stream.entry", agentId: "agent-1", entry });
    expect(invalidatedKeys(invalidateQueries)).toEqual(
      expect.arrayContaining([
        ["scheduled-messages-upcoming"],
        ["scheduled-messages", "agent-1"],
      ])
    );
  });

  it("applies server PR status changes without fetching", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    const pullRequests = [
      { url: "https://github.com/a/b/pull/1", title: "Fix", status: "Merged" },
    ];
    emit({
      type: "agent.pull_requests_changed",
      agentId: "agent-1",
      pullRequests,
    });
    expect(
      queryClient.getQueryData(["agent-pull-requests", "agent-1"])
    ).toEqual({ pullRequests });
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it("inserts an upserted agent in sorted position", () => {
    const { queryClient, emit } = renderMessages();
    queryClient.setQueryData<Agent[]>(
      ["agents"],
      [agent("old", "2026-07-16T10:00:00.000Z")]
    );

    emit({
      type: "agent.upsert",
      agent: agent("fresh", "2026-07-16T18:00:00.000Z"),
    });

    expect(
      queryClient.getQueryData<Agent[]>(["agents"])?.map((a) => a.id)
    ).toEqual(["fresh", "old"]);
  });

  it("does not treat an upsert before the initial snapshot as a complete list", () => {
    const { queryClient, emit } = renderMessages();
    emit({ type: "agent.upsert", agent: agent("unrelated") });
    expect(queryClient.getQueryData(["agents"])).toBeUndefined();
    emit({ type: "snapshot", agents: [agent("selected"), agent("unrelated")] });
    expect(queryClient.getQueryData<Agent[]>(["agents"])).toHaveLength(2);
  });

  it("removes only the deleted agent without seeding an uninitialized list", () => {
    const { queryClient, emit } = renderMessages();
    queryClient.setQueryData<Agent[]>(
      ["agents"],
      [agent("keep"), agent("drop")]
    );

    emit({ type: "agent.deleted", agentId: "drop" });

    expect(
      queryClient.getQueryData<Agent[]>(["agents"])?.map((a) => a.id)
    ).toEqual(["keep"]);

    // An unrelated delete must not turn a pending list into a successful
    // empty list, which would redirect a valid deep link to /agents.
    queryClient.removeQueries({ queryKey: ["agents"] });
    emit({ type: "agent.deleted", agentId: "drop" });
    expect(queryClient.getQueryData<Agent[]>(["agents"])).toBeUndefined();
  });

  it("refreshes the review summary when an agent is archived", () => {
    const { queryClient, emit } = renderMessages();
    queryClient.setQueryData(AGENT_REVIEWS_QUERY_KEY, { agents: {} });
    emit({ type: "agent.deleted", agentId: "drop" });
    // An archived reviewer's outcome stays on its parent's card, as archived.
    expect(
      queryClient.getQueryState(AGENT_REVIEWS_QUERY_KEY)?.isInvalidated
    ).toBe(true);
  });

  it("switches a freshly cached identity to archived history on deletion and refreshes only its metadata", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    const identity = {
      ...agent("drop"),
      projectId: "project",
      archived: false,
      seat: 2,
      rootId: "root",
    };
    queryClient.setQueryData(["agents"], [agent("drop")]);
    queryClient.setQueryData(["agent-identity", "drop"], identity);
    queryClient.setQueryData(["agent-identity", "keep"], {
      ...identity,
      id: "keep",
    });
    emit({ type: "agent.deleted", agentId: "drop" });
    expect(queryClient.getQueryData(["agent-identity", "drop"])).toMatchObject({
      archived: true,
      projectId: "project",
      seat: 2,
    });
    expect(
      queryClient.getQueryState(["agent-identity", "drop"])?.isInvalidated
    ).toBe(true);
    expect(
      queryClient.getQueryState(["agent-identity", "keep"])?.isInvalidated
    ).toBe(false);
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["agent-identity", "drop"],
      exact: true,
    });
  });

  it("updates identity membership on a live project move including explicit null", () => {
    const { queryClient, emit } = renderMessages();
    queryClient.setQueryData(["agent-identity", "moved"], {
      ...agent("moved"),
      projectId: "old",
      archived: false,
      seat: 2,
      rootId: "root",
    });
    emit({
      type: "agent.upsert",
      agent: { ...agent("moved"), projectId: "new" },
    });
    expect(queryClient.getQueryData(["agent-identity", "moved"])).toMatchObject(
      { projectId: "new", archived: false, seat: 2 }
    );
    emit({
      type: "agent.upsert",
      agent: { ...agent("moved"), projectId: null },
    });
    expect(queryClient.getQueryData(["agent-identity", "moved"])).toMatchObject(
      { projectId: null, archived: false, seat: 2 }
    );
  });

  it("routes diff state to the include-uncommitted stats key", () => {
    const { queryClient, emit } = renderMessages();
    const pushed = { added: 3, deleted: 4, files: 2, computedAt: 123 };

    emit({
      type: "agent.diff_state_changed",
      agentId: "a1",
      diffStats: pushed,
    });

    expect(queryClient.getQueryData(diffStatsQueryKey("a1", true))).toEqual(
      pushed
    );
  });

  it("marks seen only the files named in the event", () => {
    const { queryClient, emit } = renderMessages();
    const file = (name: string, updatedAt: string): FileItem => ({
      id: name.length,
      name,
      updatedAt,
      size: 1,
      url: `/files/${name}`,
      mimeType: "image/png",
      media: "image",
    });
    queryClient.setQueryData<FileItem[]>(
      ["files", "a1"],
      [
        file("shot.png", "2026-07-16T10:00:00.000Z"),
        file("other.png", "2026-07-16T10:00:00.000Z"),
        // Same name, newer revision — the key is name+updatedAt, so a stale
        // seen-key must not mark the replacement read.
        file("shot.png", "2026-07-16T11:00:00.000Z"),
      ]
    );

    emit({
      type: "files.seen",
      agentId: "a1",
      keys: ["shot.png:2026-07-16T10:00:00.000Z"],
    });

    expect(
      queryClient
        .getQueryData<FileItem[]>(["files", "a1"])
        ?.map((f) => f.seen ?? false)
    ).toEqual([true, false, false]);
  });

  it("invalidates one agent's list and open file items on files.changed", () => {
    const { emit, invalidateQueries } = renderMessages();

    emit({ type: "files.changed", agentId: "a1" });

    // Exact, or every other agent's file list refetches on one screenshot.
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["files", "a1"],
      exact: true,
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: FILE_ITEM_QUERY_PREFIX,
    });
  });

  it("puts a chat.entry straight into the cached feed without a refetch", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    const older = personRow("event:1", "2026-09-02T10:00:01.000Z", "Reading");
    queryClient.setQueryData(["stream", "agt_1"], {
      pageParams: [undefined],
      pages: [
        { entries: [older], hasMore: false, nextCursor: null, unreadCount: 0 },
      ],
    });
    const post = {
      type: "block",
      id: "m1",
      at: "2026-09-02T10:00:02.000Z",
      block: {
        id: "m1",
        streamId: "agt_1",
        author: { kind: "agent", agentId: "agt_1" },
        toAgentId: null,
        threadId: null,
        replyTo: null,
        kind: "text",
        data: null,
        state: null,
        text: "done",
        attachments: [],
        delivered: null,
        readAt: null,
        createdAt: "2026-09-02T10:00:02.000Z",
        updatedAt: "2026-09-02T10:00:02.000Z",
      },
    };

    emit({ type: "stream.entry", agentId: "agt_1", entry: post });

    const cache = queryClient.getQueryData<{
      pages: { entries: unknown[]; unreadCount: number }[];
    }>(["stream", "agt_1"]);
    expect(cache?.pages[0]?.entries).toEqual([older, post]);
    expect(cache?.pages[0]?.unreadCount).toBe(1);
    // An agent's post moves the sidebar badge; the feed itself is not refetched.
    expectInvalidatedSet(invalidateQueries, [
      ["agent-preview", "agt_1"],
      ["chat-unread"],
    ]);

    // A status row: no badge to move, still no refetch.
    invalidateQueries.mockClear();
    emit({
      type: "stream.entry",
      agentId: "agt_1",
      entry: personRow("event:2", "2026-09-02T10:00:03.000Z", "Reading"),
    });
    expect(invalidateQueries).not.toHaveBeenCalled();
    expect(
      queryClient.getQueryData<{ pages: { entries: unknown[] }[] }>([
        "stream",
        "agt_1",
      ])?.pages[0]?.entries
    ).toHaveLength(3);
  });

  it("refreshes sidebar activity when an ask is canceled in the stream", () => {
    const { emit, invalidateQueries } = renderMessages();
    const cancellation = {
      by: { kind: "user" as const },
      at: "2026-09-02T10:00:03.000Z",
    };
    const question = block({
      id: "q1",
      body: questionBody([{ label: "Yes" }], {
        state: { cancellation },
      }),
    });
    emit({
      type: "stream.entry",
      agentId: "agt_1",
      entry: blockEntry(question),
    });
    expectInvalidatedSet(invalidateQueries, [
      ["agent-preview", "agt_1"],
      ["agents"],
      ["chat-unread"],
    ]);

    invalidateQueries.mockClear();
    const form = block({
      id: "f1",
      body: {
        kind: "form",
        data: { fields: [{ id: "note", label: "Note", type: "text" }] },
        state: { cancellation },
      },
    });
    emit({ type: "stream.entry", agentId: "agt_1", entry: blockEntry(form) });
    expectInvalidatedSet(invalidateQueries, [
      ["agent-preview", "agt_1"],
      ["agents"],
      ["chat-unread"],
    ]);
  });

  it("moves the unread badges once per turn, not on every step it republishes", () => {
    const { emit, invalidateQueries } = renderMessages();
    const running = (steps: number) =>
      turnEntry({
        id: "turn_1",
        streamId: "agt_1",
        turn: {
          settled: false,
          trace: {
            startedAt: "2026-09-02T10:00:00.000Z",
            steps: Array.from({ length: steps }, (_, i) => ({
              id: `s${i}`,
              kind: "execute",
              label: `step ${i}`,
              status: "ok" as const,
              startedAt: "2026-09-02T10:00:00.000Z",
              detail: {},
            })),
          },
        },
      });

    emit({ type: "stream.entry", agentId: "agt_1", entry: running(0) });
    expectInvalidatedSet(invalidateQueries, [
      ["agent-preview", "agt_1"],
      ["chat-unread"],
    ]);

    invalidateQueries.mockClear();
    emit({ type: "stream.entry", agentId: "agt_1", entry: running(1) });
    emit({ type: "stream.entry", agentId: "agt_1", entry: running(2) });
    expect(invalidatedKeys(invalidateQueries)).not.toContainEqual([
      "chat-unread",
    ]);

    // A new turn is a new row for the badge.
    emit({
      type: "stream.entry",
      agentId: "agt_1",
      entry: turnEntry({ id: "turn_2", streamId: "agt_1" }),
    });
    expectInvalidatedSet(invalidateQueries, [
      ["agent-preview", "agt_1"],
      ["agent-preview", "agt_1"],
      ["agent-preview", "agt_1"],
      ["chat-unread"],
    ]);
  });

  it("rebases the feed once live rows outgrow the newest page", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    const row = (i: number) =>
      personRow(
        `event:${i}`,
        `2026-09-02T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`
      );
    queryClient.setQueryData(["stream", "agt_1"], {
      pageParams: [undefined],
      pages: [
        {
          entries: Array.from({ length: LIVE_HEAD_ROWS }, (_, i) => row(i)),
          hasMore: false,
          nextCursor: null,
          unreadCount: 0,
        },
      ],
    });

    emit({
      type: "stream.entry",
      agentId: "agt_1",
      entry: row(LIVE_HEAD_ROWS),
    });

    // Still placed — the reader sees it at once — and then folded back.
    expect(
      queryClient.getQueryData<{ pages: { entries: unknown[] }[] }>([
        "stream",
        "agt_1",
      ])?.pages[0]?.entries
    ).toHaveLength(LIVE_HEAD_ROWS + 1);
    expectInvalidatedSet(invalidateQueries, [["stream", "agt_1"]]);
  });

  it("falls back to a refetch for a chat.entry it cannot place", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    queryClient.setQueryData(["stream", "agt_1"], {
      pageParams: [undefined],
      pages: [
        {
          entries: [personRow("event:5", "2026-09-02T10:00:05.000Z", "later")],
          hasMore: true,
          nextCursor: "c1",
          unreadCount: 0,
        },
      ],
    });

    // Older than the loaded head, with pages below it not loaded.
    emit({
      type: "stream.entry",
      agentId: "agt_1",
      entry: personRow("event:1", "2026-09-02T10:00:01.000Z", "earlier"),
    });
    expectInvalidatedSet(invalidateQueries, [["stream", "agt_1"]]);

    // A feed this tab never fetched has nothing to patch and nothing to refetch.
    invalidateQueries.mockClear();
    emit({
      type: "stream.entry",
      agentId: "agt_never",
      entry: personRow("event:1", "2026-09-02T10:00:01.000Z"),
    });
    expect(invalidateQueries).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(["stream", "agt_never"])).toBeUndefined();
  });

  it("applies a chat.read to the count and the rows it covered, nothing else", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    const status = {
      type: "status",
      id: "event:1",
      eventType: "done",
      message: "x",
      at: "2026-09-02T10:00:01.000Z",
    };
    const unread = {
      type: "block",
      id: "m1",
      at: "2026-09-02T10:00:02.000Z",
      block: {
        id: "m1",
        author: { kind: "agent", agentId: "agt_1" },
        toAgentId: null,
        threadId: null,
        readAt: null,
        createdAt: "2026-09-02T10:00:02.000Z",
      },
    };
    queryClient.setQueryData(["stream", "agt_1"], {
      pageParams: [undefined],
      pages: [
        {
          entries: [status, unread],
          hasMore: false,
          nextCursor: null,
          unreadCount: 3,
        },
      ],
    });

    emit({
      type: "stream.read",
      agentId: "agt_1",
      unreadCount: 0,
      readAt: "2026-09-02T10:00:09.000Z",
      upToAt: null,
    });

    const cache = queryClient.getQueryData<{
      pages: {
        entries: { block?: { readAt: string | null } }[];
        unreadCount: number;
      }[];
    }>(["stream", "agt_1"]);
    expect(cache?.pages[0]?.unreadCount).toBe(0);
    expect(cache?.pages[0]?.entries[0]).toBe(status);
    expect(cache?.pages[0]?.entries[1]?.block?.readAt).toBe(
      "2026-09-02T10:00:09.000Z"
    );
    expectInvalidatedSet(invalidateQueries, [["chat-unread"]]);
  });

  it("does not refetch the chat feed for an agent name update", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    const before = agent("agt_1") as Agent;
    queryClient.setQueryData<Agent[]>(["agents"], [before]);

    emit({
      type: "agent.upsert",
      agent: { ...before, name: "Renamed agent" },
    });
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it("refetches routing completion after the delayed first metadata request settles", async () => {
    const { emit, queryClient } = renderMessages();
    const resolvers: ((value: { completed: boolean }) => void)[] = [];
    const fetches = [
      vi.fn(
        () =>
          new Promise<{ completed: boolean }>((resolve) =>
            resolvers.push(resolve)
          )
      ),
      vi.fn(
        () =>
          new Promise<{ completed: boolean }>((resolve) =>
            resolvers.push(resolve)
          )
      ),
    ];
    const keys = [
      ["message-metadata", "agt_1", "opener"],
      ["message-metadata", "agt_1", "other"],
    ];
    const observers = keys.map(
      (queryKey, i) =>
        new QueryObserver(queryClient, {
          queryKey,
          queryFn: fetches[i],
          retry: false,
        })
    );
    const subscriptions = observers.map((observer) =>
      observer.subscribe(() => {})
    );
    try {
      await waitFor(() => expect(resolvers).toHaveLength(2));
      emit({ type: "routing.metadata_changed", streamId: "agt_1" });
      emit({ type: "routing.metadata_changed", streamId: "agt_1" });
      for (const fetch of fetches) fetch.mockResolvedValue({ completed: true });
      await act(async () => {
        for (const resolve of resolvers) resolve({ completed: false });
      });
      await waitFor(() => {
        for (const key of keys)
          expect(queryClient.getQueryData(key)).toEqual({ completed: true });
      });
      for (const fetch of fetches) expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      for (const unsubscribe of subscriptions) unsubscribe();
    }
  });

  it("refreshes a metadata GET that began before the reconnect snapshot", async () => {
    const { emit, queryClient } = renderMessages();
    let resolveFirst!: (value: { routing: string[] }) => void;
    const fetch = vi.fn(
      () =>
        new Promise<{ routing: string[] }>((resolve) => {
          resolveFirst = resolve;
        })
    );
    const key = ["message-metadata", "agt_1", "opener"];
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: fetch,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      emit({ type: "snapshot", agents: [] });
      fetch.mockResolvedValue({ routing: ["completed"] });
      await act(async () => {
        resolveFirst({ routing: [] });
      });
      await waitFor(() =>
        expect(queryClient.getQueryData(key)).toEqual({
          routing: ["completed"],
        })
      );
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("routes pending and settled evidence through SSE without broad stream invalidations, and refreshes on reconnect", () => {
    const { emit, queryClient, invalidateQueries } = renderMessages();
    const pending = [
      {
        turnId: 1,
        agentId: "agt_1",
        streamId: "agt_1",
        threadId: null,
        messageIds: ["opener"],
        startedAt: 100,
        deadlineAt: 3100,
      },
    ];
    emit({ type: "routing.pending", streamId: "agt_1", pending });
    expect(queryClient.getQueryData(["routing-pending", "agt_1"])).toEqual({
      pending,
    });
    expect(invalidateQueries).not.toHaveBeenCalled();
    emit({ type: "routing.metadata_changed", streamId: "agt_1" });
    expectInvalidatedSet(invalidateQueries, [
      ["message-metadata", "agt_1"],
      ["routing-experiment-settings"],
    ]);
    emit({ type: "routing.pending", streamId: "agt_1", pending: [] });
    expect(queryClient.getQueryData(["routing-pending", "agt_1"])).toEqual({
      pending: [],
    });
    invalidateQueries.mockClear();
    emit({ type: "snapshot", agents: [] });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["routing-pending"],
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["routing-experiment-settings"],
    });
    emit({ type: "routing.pending", streamId: "agt_1", pending });
    emit({ type: "routing.config_changed", mode: "off", configured: false });
    expect(queryClient.getQueryData(["routing-pending", "agt_1"])).toEqual({
      pending: [],
    });
    emit({ type: "routing.pending", streamId: "agt_1", pending });
    act(() => FakeEventSource.instances[0]!.fail(false));
    expect(queryClient.getQueryData(["routing-pending", "agt_1"])).toEqual({
      pending: [],
    });
  });

  it("refetches an agent's chat feed and the sidebar unread summary on chat.changed", () => {
    const { emit, invalidateQueries } = renderMessages();

    emit({ type: "stream.changed", agentId: "agt_1" });
    expectInvalidatedSet(invalidateQueries, [
      ["agent-preview"],
      ["stream", "agt_1"],
      ["stream", "agt_1", "thread"],
      ["chat-unread"],
    ]);
  });

  it("refreshes authored previews on live posts, replacements and removals in a parent stream", () => {
    const { emit, invalidateQueries } = renderMessages();
    const entry = personRow("preview-post", "2026-09-02T10:00:00.000Z");
    entry.block.author = { kind: "agent", agentId: "child" };
    for (const attachments of [
      [
        {
          type: "preview" as const,
          previewId: "prv_fixtureas00",
          port: 3000,
          path: "/",
          runnerLabel: null,
          openUrl: "/api/v1/previews/prv_fixtureas00/open",
          url: "https://first.test",
          title: "First",
        },
      ],
      [
        {
          type: "preview" as const,
          previewId: "prv_fixtureas01",
          port: 3000,
          path: "/",
          runnerLabel: null,
          openUrl: "/api/v1/previews/prv_fixtureas01/open",
          url: "https://next.test",
          title: "Next",
        },
      ],
      [],
    ]) {
      invalidateQueries.mockClear();
      entry.block.attachments = attachments;
      emit({ type: "stream.entry", agentId: "parent", entry });
      expect(invalidatedKeys(invalidateQueries)).toContainEqual([
        "agent-preview",
        "child",
      ]);
    }
  });

  it("invalidates attention history when an agent is archived", () => {
    const { emit, invalidateQueries } = renderMessages();
    emit({ type: "agent.deleted", agentId: "agt_1" });
    expect(invalidatedKeys(invalidateQueries)).toContainEqual([
      "attention-history",
    ]);
  });

  it("refreshes attention history without churning the agent feed", () => {
    const { emit, invalidateQueries } = renderMessages();
    emit({ type: "attention.history_changed" });
    expect(invalidatedKeys(invalidateQueries)).toEqual([["attention-history"]]);
  });

  it("invalidates the collection each bare change event names", () => {
    const { emit, invalidateQueries } = renderMessages();

    emit({ type: "job.changed" });
    emit({ type: "template.changed" });
    emit({ type: "brain.changed", repoRoot: "/repo" });
    emit({ type: "task.changed", taskId: "task-1", projectId: "project-1" });
    emit({ type: "agent_models.changed", agentType: "codex" });

    // Ordered on purpose here, unlike the within-one-event assertions above:
    // the sequence is the test's own emit order, so it is what proves each
    // event invalidates its own collection instead of all three sharing one.
    expect(invalidatedKeys(invalidateQueries)).toEqual([
      ["jobs"],
      ["agents"],
      ["jobs"],
      ["templates"],
      ["brain"],
      ["tasks"],
      ["agent-models"],
      ["agent-config"],
    ]);
  });

  it("doesn't reread the model catalog over filter edits still saving", () => {
    const { emit, invalidateQueries, queryClient } = renderMessages();
    vi.spyOn(queryClient, "isMutating").mockReturnValue(1);
    emit({ type: "agent_models.changed", agentType: "codex" });
    expect(invalidatedKeys(invalidateQueries)).toEqual([["agent-config"]]);
    expect(queryClient.isMutating).toHaveBeenCalledWith({
      mutationKey: ["agent-model-availability"],
    });
    invalidateQueries.mockClear();
    emit({ type: "runners.changed" });
    expect(invalidatedKeys(invalidateQueries)).not.toContainEqual([
      "agent-models",
    ]);
    expect(invalidatedKeys(invalidateQueries)).not.toContainEqual([
      "runner-engine-catalog",
    ]);
  });

  const previewFixture = {
    id: "prv_fixture0001",
    agentId: "a1",
    runnerId: "rnr_fixture",
    runnerLabel: "devbox",
    title: "Shop",
    port: 3000,
    path: "/",
    status: "open" as const,
    openUrl: "/api/v1/previews/prv_fixture0001/open",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    closedAt: null,
  };

  it("writes preview.updated into the metadata and a live session", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    queryClient.setQueryData(["preview-session", previewFixture.id], {
      status: "ready",
      frameUrl: "http://127.0.0.1:41234/",
      frameOrigin: "http://127.0.0.1:41234",
      preview: previewFixture,
    });
    const renamed = { ...previewFixture, title: "Store" };
    emit({ type: "preview.updated", preview: renamed });
    expect(queryClient.getQueryData(["preview", previewFixture.id])).toEqual(
      renamed
    );
    expect(
      queryClient.getQueryData(["preview-session", previewFixture.id])
    ).toMatchObject({ status: "ready", preview: { title: "Store" } });
    expect(invalidatedKeys(invalidateQueries)).toEqual([
      ["agent-preview", "a1"],
    ]);

    emit({
      type: "preview.updated",
      preview: { ...renamed, status: "closed" },
    });
    expect(
      queryClient.getQueryData(["preview-session", previewFixture.id])
    ).toMatchObject({ status: "closed" });
  });

  it("marks a preview closed everywhere on preview.closed", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    queryClient.setQueryData(["preview", previewFixture.id], previewFixture);
    queryClient.setQueryData(["preview-session", previewFixture.id], {
      status: "ready",
      frameUrl: "http://127.0.0.1:41234/",
      frameOrigin: "http://127.0.0.1:41234",
      preview: previewFixture,
    });
    emit({
      type: "preview.closed",
      previewId: previewFixture.id,
      agentId: "a1",
    });
    expect(
      queryClient.getQueryData(["preview", previewFixture.id])
    ).toMatchObject({ status: "closed" });
    expect(
      queryClient.getQueryData(["preview-session", previewFixture.id])
    ).toMatchObject({ status: "closed", preview: { status: "closed" } });
    expect(invalidatedKeys(invalidateQueries)).toEqual([
      ["agent-preview", "a1"],
    ]);
    // Never seen here: read it fresh rather than invent its metadata.
    emit({
      type: "preview.closed",
      previewId: "prv_unknown0001",
      agentId: "a2",
    });
    expect(queryClient.getQueryData(["preview", "prv_unknown0001"])).toBe(
      undefined
    );
    expect(invalidatedKeys(invalidateQueries)).toContainEqual([
      "preview",
      "prv_unknown0001",
    ]);
  });

  it("wakes a pane waiting on its runner when runners change, leaving ready frames alone", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    queryClient.setQueryData(["preview-session", "prv_offline0001"], {
      status: "runner_offline",
      preview: previewFixture,
    });
    queryClient.setQueryData(["preview-session", "prv_ready00001"], {
      status: "ready",
      frameUrl: "http://127.0.0.1:41234/",
      frameOrigin: "http://127.0.0.1:41234",
      preview: previewFixture,
    });
    emit({ type: "runners.changed" });
    expect(invalidatedKeys(invalidateQueries)).toEqual(
      expect.arrayContaining([["preview"], ["preview-session"]])
    );
    expect(
      queryClient.getQueryState(["preview-session", "prv_offline0001"])
        ?.isInvalidated
    ).toBe(true);
    expect(
      queryClient.getQueryState(["preview-session", "prv_ready00001"])
        ?.isInvalidated
    ).toBe(false);
  });

  it("rereads only the runner list on a runner's load sample", () => {
    const { emit, invalidateQueries } = renderMessages();
    emit({ type: "runners.changed", snapshot: "health" });
    expect(invalidatedKeys(invalidateQueries)).toEqual([
      ["runners"],
      ["launch-targets"],
      ["runner-installer"],
    ]);
  });

  it("rereads the sign-in when a runner's sign-in changes", () => {
    const { emit, invalidateQueries } = renderMessages();
    emit({ type: "runners.changed", snapshot: "engine-logins" });
    expect(invalidatedKeys(invalidateQueries)).toEqual([
      ["runners"],
      ["engine-login"],
    ]);
  });

  it("invalidates project membership collections when a project changes", () => {
    const { emit, invalidateQueries } = renderMessages();
    emit({ type: "project.changed" });
    expect(invalidatedKeys(invalidateQueries)).toEqual([
      ["projects"],
      ["agents"],
      ["templates"],
      ["jobs"],
    ]);
  });

  it("acks a notification only when one was actually shown", () => {
    const { emit } = renderMessages();
    const payload = {
      type: "notification",
      notificationId: "n1",
      agentId: "a1",
      agentName: "Agent One",
      eventType: "done",
      message: "finished",
    };

    // Permission denied — nothing was displayed, so the server must keep the
    // notification queued for whichever tab can show it.
    emit(payload);
    expect(showWebNotification).toHaveBeenCalledWith(
      expect.objectContaining({ agentName: "Agent One", eventType: "done" })
    );
    expect(fetchMock).not.toHaveBeenCalled();

    vi.mocked(showWebNotification).mockReturnValue(true);
    emit(payload);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/notifications/ack",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        // keepalive, or the ack is cancelled when the click navigates away.
        keepalive: true,
        body: JSON.stringify({ notificationId: "n1" }),
      })
    );
  });

  it("handles the rejection of a fire-and-forget ack", async () => {
    // The ack is never awaited, so a failed one — offline, server restarting —
    // has to be swallowed at the call site or it surfaces as an unhandled
    // rejection in the user's console. Assert the handler is attached rather
    // than that nothing threw: the whole dispatch runs inside a try/catch, so
    // a not-toThrow assertion here would pass with the .catch() deleted.
    const { emit } = renderMessages();
    vi.mocked(showWebNotification).mockReturnValue(true);
    const rejection = Promise.reject(new Error("offline"));
    const attachCatch = vi.spyOn(rejection, "catch");
    fetchMock.mockReturnValueOnce(rejection);

    emit({
      type: "notification",
      notificationId: "n1",
      agentId: "a1",
      agentName: "Agent One",
      eventType: "done",
      message: "finished",
    });

    expect(attachCatch).toHaveBeenCalled();
    await act(async () => {});
    rejection.catch(() => {});
  });

  it("caches a pushed release snapshot under the response shape", () => {
    const { queryClient, emit } = renderMessages();
    const snapshot = { currentTag: "v1.0.0", updateAvailable: true };

    emit({ type: "release.cached_info_changed", snapshot });

    // The query's own fetch returns { snapshot }, so the push has to match or
    // consumers read undefined off a populated cache.
    expect(queryClient.getQueryData(CACHED_RELEASE_INFO_QUERY_KEY)).toEqual({
      snapshot,
    });
  });

  it("stores the Mac app's pushed update state", () => {
    const { queryClient, emit } = renderMessages();
    const update = {
      connected: true,
      state: {
        version: "1.0.1",
        phase: "checking" as const,
        availableVersion: null,
        checkedAt: null,
        error: null,
        automatic: false,
      },
    };

    emit({ type: "mac_app.update_changed", update });

    expect(queryClient.getQueryData(MAC_APP_UPDATE_QUERY_KEY)).toEqual(update);
  });

  it("ignores an unparseable frame and keeps handling the next one", () => {
    const { queryClient, emit, emitRaw } = renderMessages();
    queryClient.setQueryData<Agent[]>(["agents"], [agent("keep")]);

    expect(() => emitRaw("not json")).not.toThrow();
    expect(
      queryClient.getQueryData<Agent[]>(["agents"])?.map((a) => a.id)
    ).toEqual(["keep"]);

    // A poisoned frame must not wedge the stream.
    emit({ type: "agent.deleted", agentId: "keep" });
    expect(queryClient.getQueryData<Agent[]>(["agents"])).toEqual([]);
  });

  it("invalidates history list and detail after missed cleanup events on reconnect", () => {
    const { queryClient, emit } = renderMessages();
    queryClient.setQueryData(["history", "agents", {}], { agents: [] });
    queryClient.setQueryData(["history", "agent", "agt_cleanup"], {
      agent: {},
    });
    emit({ type: "snapshot", agents: [] });
    expect(
      queryClient.getQueryState(["history", "agents", {}])?.isInvalidated
    ).toBe(true);
    expect(
      queryClient.getQueryState(["history", "agent", "agt_cleanup"])
        ?.isInvalidated
    ).toBe(true);
  });

  it("invalidates history list and detail on archive_cleanup.changed", () => {
    const { emit, invalidateQueries } = renderMessages();

    emit({ type: "archive_cleanup.changed", agentId: "agt_cleanup" });

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["history", "agents"],
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["history", "agent", "agt_cleanup"],
      exact: true,
    });
  });

  it("invalidates codex-auto-reset on live event and after missed events on reconnect snapshot", () => {
    const { queryClient, emit } = renderMessages();
    queryClient.setQueryData(["codex-auto-reset", "runner-a"], {
      enabled: true,
      leadTimeMinutes: 30,
      lastAttempt: null,
    });

    emit({ type: "codex_auto_reset.changed", runnerId: "runner-a" });
    expect(
      queryClient.getQueryState(["codex-auto-reset", "runner-a"])?.isInvalidated
    ).toBe(true);

    // Reset state, then simulate a reconnect snapshot after a missed event.
    queryClient.setQueryData(["codex-auto-reset", "runner-a"], {
      enabled: true,
      leadTimeMinutes: 30,
      lastAttempt: null,
    });
    emit({ type: "snapshot", agents: [] });
    expect(
      queryClient.getQueryState(["codex-auto-reset", "runner-a"])?.isInvalidated
    ).toBe(true);
  });

  it("ignores an event type it does not know", () => {
    const { queryClient, emit, invalidateQueries } = renderMessages();
    queryClient.setQueryData<Agent[]>(["agents"], [agent("keep")]);

    emit({ type: "agent.invented_by_a_newer_server", agentId: "keep" });

    expect(
      queryClient.getQueryData<Agent[]>(["agents"])?.map((a) => a.id)
    ).toEqual(["keep"]);
    expect(invalidateQueries).not.toHaveBeenCalled();
  });
});

describe("applyStreamEntry and blocks shown in threads", () => {
  const feedKey = streamFeedQueryKey("agt_1");
  const seed = (queryClient: QueryClient, entries: StreamEntry[]) =>
    queryClient.setQueryData<FeedCache>(feedKey, {
      pageParams: [undefined],
      pages: [{ entries, hasMore: false, nextCursor: null, unreadCount: 0 }],
    });
  const finding = (record = findingRecord()) =>
    findingBlock(
      "f1",
      { severity: "minor", title: "Naming", body: "" },
      { record, updatedAt: "2026-09-02T10:05:00.000Z" }
    );

  it("inserts live launch replies only into the full and matching child feeds, while updating their thread", () => {
    const client = new QueryClient();
    const launch = launchBlock({ id: "launch-child", toAgentId: "child" });
    const cache: FeedCache = {
      pageParams: [undefined],
      pages: [
        {
          entries: [blockEntry(launch)],
          hasMore: false,
          nextCursor: null,
          unreadCount: 0,
        },
      ],
    };
    for (const scope of [false, true, "child", "sibling"] as const)
      client.setQueryData(streamFeedQueryKey("agt_1", scope), cache);
    client.setQueryData(threadQueryKey("agt_1", launch.id), {
      root: launch,
      replies: [],
    });
    const reply = block({
      id: "live-launch",
      threadId: launch.id,
      replyTo: launch.id,
      author: { kind: "agent", agentId: "child" },
      text: "Live progress",
      createdAt: "2026-09-02T10:10:00.000Z",
    });
    applyStreamEntry(client, "agt_1", {
      ...blockEntry(reply),
      launchThread: true,
      launchAgentId: "child",
    });
    for (const scope of [false, true, "child", "sibling"] as const) {
      const entries = client.getQueryData<FeedCache>(
        streamFeedQueryKey("agt_1", scope)
      )!.pages[0]!.entries;
      expect(entries.some((entry) => entry.id === reply.id)).toBe(
        scope === true || scope === "child"
      );
      expect(
        entries.find((entry) => entry.id === launch.id)!.block.replyCount
      ).toBe(1);
    }
    expect(
      client.getQueryData<StreamThreadResponse>(
        threadQueryKey("agt_1", launch.id)
      )!.replies
    ).toEqual([reply]);
    const ordinary = {
      ...reply,
      id: "ordinary-thread-reply",
      threadId: "ordinary",
      replyTo: "ordinary",
    };
    applyStreamEntry(client, "agt_1", blockEntry(ordinary));
    expect(
      client
        .getQueryData<FeedCache>(streamFeedQueryKey("agt_1", true))!
        .pages[0]!.entries.some((entry) => entry.id === ordinary.id)
    ).toBe(false);
  });

  it("files a finding's change into the review that shows it and the finding's own page", () => {
    const queryClient = new QueryClient();
    const review = reviewBlock({ id: "rv1", findings: [finding()] });
    seed(queryClient, [blockEntry(review)]);
    queryClient.setQueryData<StreamThreadResponse>(
      threadQueryKey("agt_1", "rv1"),
      { root: review, replies: [] }
    );
    queryClient.setQueryData<StreamThreadResponse>(
      threadQueryKey("agt_1", "f1"),
      { root: finding(), replies: [] }
    );
    const fixed = finding(findingRecord("fixed"));
    applyStreamEntry(queryClient, "agt_1", blockEntry(fixed));

    const reviewPage = queryClient.getQueryData<StreamThreadResponse>(
      threadQueryKey("agt_1", "rv1")
    )!;
    // Drawn by the review, not listed as a reply under it.
    expect(reviewPage.replies).toEqual([]);
    expect(reviewPage.root.blocks![0]!.state).toEqual(findingRecord("fixed"));
    // The finding's own page is rooted at it.
    expect(
      queryClient.getQueryData<StreamThreadResponse>(
        threadQueryKey("agt_1", "f1")
      )!.root
    ).toEqual(fixed);
    // The feed's review counts no reply for it.
    const row =
      queryClient.getQueryData<FeedCache>(feedKey)!.pages[0]!.entries[0]!;
    expect(row.block.replyCount).toBeUndefined();
  });

  it("promotes a standalone threaded review before its launch is loaded", () => {
    const queryClient = new QueryClient();
    seed(queryClient, []);
    const review = reviewBlock({
      id: "rv-unloaded",
      threadId: "old-launch",
      replyTo: "old-launch",
    });
    applyStreamEntry(queryClient, "agt_1", blockEntry(review));
    expect(
      queryClient
        .getQueryData<FeedCache>(feedKey)!
        .pages[0]!.entries.map((e) => e.id)
    ).toEqual(["rv-unloaded"]);
  });

  it("promotes failed parent asks and updates recovery state through SSE", () => {
    const queryClient = new QueryClient();
    seed(queryClient, []);
    const ask = block({
      id: "failed-parent",
      threadId: "old-launch",
      replyTo: "old-launch",
      toAgentId: "agt_1",
      delivered: false,
      author: { kind: "agent", agentId: "agt_2" },
      body: {
        kind: "question",
        data: { options: [{ label: "Yes" }], parentHandled: true },
        state: {},
      },
    });
    applyStreamEntry(queryClient, "agt_1", blockEntry(ask));
    let page = queryClient.getQueryData<FeedCache>(feedKey)!.pages[0]!;
    expect(page.entries.map((e) => e.id)).toEqual(["failed-parent"]);
    expect(page.openInputs?.map((b) => b.id)).toEqual(["failed-parent"]);
    applyStreamEntry(
      queryClient,
      "agt_1",
      blockEntry({
        ...ask,
        delivered: true,
        updatedAt: "2026-09-02T10:07:00.000Z",
      })
    );
    page = queryClient.getQueryData<FeedCache>(feedKey)!.pages[0]!;
    expect(page.openInputs).toEqual([]);
    expect(page.entries[0]!.block.delivered).toBe(true);
  });

  it("keeps the first page's open asks in step with a question asked in a thread", () => {
    const queryClient = new QueryClient();
    const card = launchBlock({ id: "card", toAgentId: "agt_2" });
    seed(queryClient, [blockEntry(card)]);
    const ask = block({
      id: "q1",
      author: { kind: "agent", agentId: "agt_2" },
      threadId: "card",
      replyTo: "card",
      createdAt: "2026-09-02T10:06:00.000Z",
      body: questionBody([{ label: "Yes" }]),
    });
    applyStreamEntry(queryClient, "agt_1", blockEntry(ask));
    let first = queryClient.getQueryData<FeedCache>(feedKey)!.pages[0]!;
    expect(first.openInputs?.map((b) => b.id)).toEqual(["q1"]);
    // The same ask appears in the main stream and in its original thread.
    expect(first.entries.map((e) => e.id)).toEqual(["card", "q1"]);

    applyStreamEntry(
      queryClient,
      "agt_1",
      blockEntry({
        ...ask,
        state: answered("Yes"),
        updatedAt: "2026-09-02T10:07:00.000Z",
      } as Block)
    );
    first = queryClient.getQueryData<FeedCache>(feedKey)!.pages[0]!;
    expect(first.openInputs).toEqual([]);
    expect(first.entries.find((e) => e.id === "q1")?.block.state).toEqual(
      answered("Yes")
    );
  });

  it("adds a top-level ask to the open list as well as the feed", () => {
    const queryClient = new QueryClient();
    seed(queryClient, []);
    const ask = block({
      id: "q2",
      createdAt: "2026-09-02T10:06:00.000Z",
      body: questionBody([{ label: "Yes" }]),
    });
    applyStreamEntry(queryClient, "agt_1", blockEntry(ask));
    const first = queryClient.getQueryData<FeedCache>(feedKey)!.pages[0]!;
    expect(first.entries.map((e) => e.id)).toEqual(["q2"]);
    expect(first.openInputs?.map((b) => b.id)).toEqual(["q2"]);
  });
});

describe("live checklist collections", () => {
  it("updates a checklist once by ID in every eligible view, ignores stale versions and preserves other inbox collections", () => {
    const client = new QueryClient();
    const root = "agt_1";
    const scopes = [false, true, "child", "sibling"] as const;
    const input = block({ id: "ask", body: questionBody([{ label: "Yes" }]) });
    for (const scope of scopes)
      client.setQueryData<FeedCache>(streamFeedQueryKey(root, scope), {
        pageParams: [undefined, "older"],
        pages: [
          {
            entries: [],
            hasMore: true,
            nextCursor: "older",
            unreadCount: 7,
            openInputs: [input],
            threadLinks: [],
          },
          { entries: [], hasMore: false, nextCursor: null, unreadCount: 0 },
        ],
      });
    const plan = block({
      id: "plan",
      streamId: root,
      author: { kind: "agent", agentId: "child" },
      threadId: "launch",
      body: tasksBody([{ id: "one", text: "Build" }]),
    });
    const get = (scope: boolean | string) =>
      client.getQueryData<FeedCache>(streamFeedQueryKey(root, scope))!;
    for (const status of ["todo", "now", "done"] as const) {
      const version = block({
        ...plan,
        body: tasksBody([{ id: "one", text: "Build" }], {
          items: { one: status },
        }),
        updatedAt: `2026-10-0${status === "todo" ? 1 : status === "now" ? 2 : 3}T00:00:00.000Z`,
      });
      applyStreamEntry(client, root, {
        ...blockEntry(version),
        launchThread: true,
        launchAgentId: "child",
      });
      for (const scope of [true, "child"])
        expect(get(scope).pages[0]!.checklists).toEqual([version]);
      expect(get(false).pages[0]!.checklists ?? []).toEqual([]);
      expect(get("sibling").pages[0]!.checklists ?? []).toEqual([]);
      // The first visible stream row counts as unread once; progress
      // replacements preserve that count and add no approval/input state.
      for (const scope of [true, "child"])
        expect(get(scope).pages[0]!.unreadCount).toBe(8);
      for (const scope of [false, "sibling"])
        expect(get(scope).pages[0]!.unreadCount).toBe(7);
    }
    applyStreamEntry(client, root, blockEntry(plan));
    applyStreamEntry(
      client,
      root,
      blockEntry({ ...plan, id: "foreign", streamId: "tsk_other" })
    );
    const current = get("child").pages[0]!.checklists!;
    expect(current).toHaveLength(1);
    expect(current[0]!.state).toEqual({ items: { one: "done" } });
    expect(get("child").pages[0]!.openInputs).toEqual([input]);
    expect(get("child").pages[0]!.threadLinks).toEqual([]);
    expect(get("child").pages[0]!.unreadCount).toBe(8);
    expect(get("child").pages[1]!.checklists).toBeUndefined();
  });
});

describe("checklist reconnect recovery", () => {
  const page = (entries: StreamEntry[]): StreamFeedResponse => ({
    entries,
    hasMore: false,
    nextCursor: null,
    unreadCount: 0,
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("replaces the actual selected checklist collection after a reconnect snapshot", async () => {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const plan = block({
      id: "reconnect-plan",
      streamId: "agt_1",
      body: tasksBody([{ id: "one", text: "Build" }]),
    });
    apiMock.mockResolvedValue({ ...page([]), checklists: [plan] });
    const { result } = renderHook(
      () => {
        useSSE("authenticated");
        return useStreamFeedSelect(
          "agt_1",
          (_entries, across) => across.checklists
        );
      },
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      }
    );
    await waitFor(() => expect(result.current.data).toEqual([plan]));
    const done = {
      ...plan,
      state: { items: { one: "done" } },
      updatedAt: "2026-10-04T00:00:00.000Z",
    } as Block;
    apiMock.mockResolvedValue({ ...page([]), checklists: [done] });
    // Transient disconnect/reconnect under the same EventSource instance.
    act(() => FakeEventSource.instances[0].fail(false));
    act(() =>
      FakeEventSource.instances[0].emit({ type: "snapshot", agents: [] })
    );
    await waitFor(() => expect(result.current.data).toEqual([done]));
  });
});

describe("live resource collections", () => {
  const page = (
    entries: StreamEntry[],
    threadLinks: Block[] = []
  ): StreamFeedResponse => ({
    entries,
    threadLinks,
    hasMore: false,
    nextCursor: null,
    unreadCount: 0,
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("keeps bounded direct/thread resources through generic batches, scoped updates and type replacement", () => {
    const client = new QueryClient();
    const resource = block({
      id: "resource",
      attachments: [
        {
          type: "preview",
          previewId: "prv_fixture0005",
          port: 3000,
          path: "/",
          runnerLabel: null,
          openUrl: "/api/v1/previews/prv_fixture0005/open",
          url: "https://example.com/app",
          title: "App",
        },
      ],
    });
    const host = launchBlock({
      id: "host",
      toAgentId: "child",
      blocks: [resource],
    });
    for (const scope of [false, true, "child", "sibling"])
      client.setQueryData<FeedCache>(streamFeedQueryKey("agt_1", scope), {
        pageParams: [undefined, "older"],
        pages: [
          page([], [resource]),
          page([blockEntry(host), blockEntry(resource)]),
        ],
      });
    const get = (scope: boolean | string) =>
      client.getQueryData<FeedCache>(streamFeedQueryKey("agt_1", scope))!;
    for (let i = 0; i < 50; i++)
      applyStreamEntry(
        client,
        "agt_1",
        blockEntry(
          block({
            id: `generic-${i}`,
            threadId: "host",
            attachments: [{ type: "link", url: `https://example.com/${i}` }],
          })
        )
      );
    expect(get(false).pages[0]!.threadLinks).toEqual([resource]);
    const child = block({
      id: "child-resource",
      author: { kind: "agent", agentId: "child" },
      threadId: "host",
      attachments: [{ type: "pr", url: "https://github.com/o/r/pull/1" }],
      createdAt: "2026-10-01T00:00:00Z",
    });
    applyStreamEntry(client, "agt_1", blockEntry(child));
    expect(get("child").pages[0]!.threadLinks?.map((b) => b.id)).toContain(
      child.id
    );
    expect(
      get("sibling").pages[0]!.threadLinks?.map((b) => b.id)
    ).not.toContain(child.id);
    const changed = {
      ...resource,
      attachments: [{ type: "link" as const, url: "https://example.com/doc" }],
      updatedAt: "2026-10-02T00:00:00Z",
    };
    applyStreamEntry(client, "agt_1", blockEntry(changed));
    expect(get(false).pages[0]!.threadLinks?.map((b) => b.id)).not.toContain(
      resource.id
    );
    applyStreamEntry(client, "agt_1", blockEntry(resource));
    expect(get(false).pages[0]!.threadLinks?.map((b) => b.id)).not.toContain(
      resource.id
    );
    // The ordinary paginated and recursively shown copies are replaced too.
    expect(
      get(false).pages[1]!.entries[0]!.block.blocks?.[0]?.attachments
    ).toEqual(changed.attachments);
    expect(get(false).pages[1]!.entries[1]!.block.attachments).toEqual(
      changed.attachments
    );
    for (let i = 0; i < 25; i++)
      applyStreamEntry(
        client,
        "agt_1",
        blockEntry(
          block({
            id: `resource-${i}`,
            threadId: "host",
            createdAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
            attachments: [
              {
                type: "preview",
                previewId: "prv_fixture0006",
                port: 3000,
                path: "/",
                runnerLabel: null,
                openUrl: "/api/v1/previews/prv_fixture0006/open",
                title: `Preview ${i}`,
                url: `https://example.com/app/${i}`,
              },
            ],
          })
        )
      );
    expect(get(false).pages[0]!.threadLinks).toHaveLength(20);
    expect(get(false).pages[0]!.threadLinks?.[0]?.id).toBe("resource-24");
    const latest = {
      ...get(false).pages[0]!.threadLinks![0]!,
      updatedAt: "2026-12-02T00:00:00Z",
      attachments: [
        { type: "pr" as const, url: "https://github.com/o/r/pull/25" },
      ],
    };
    applyStreamEntry(client, "agt_1", blockEntry(latest));
    applyStreamEntry(
      client,
      "agt_1",
      blockEntry({
        ...latest,
        updatedAt: "2026-12-01T00:00:00Z",
        attachments: [],
      })
    );
    expect(get(false).pages[0]!.threadLinks?.[0]).toEqual(latest);
    applyStreamEntry(
      client,
      "agt_1",
      blockEntry({ ...latest, streamId: "another" })
    );
    expect(get(false).pages[0]!.threadLinks?.[0]).toEqual(latest);
  });

  it("retains supplement-only removal revisions across stale events and refetches, allowing genuinely newer resources", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { structuralSharing: shareFeedCache } },
    });
    const key = streamFeedQueryKey("agt_1");
    const resource = block({
      id: "supplement-only",
      threadId: "old-host",
      updatedAt: "2026-10-01T00:00:00Z",
      attachments: [
        {
          type: "preview",
          previewId: "prv_fixture0007",
          port: 3000,
          path: "/",
          runnerLabel: null,
          openUrl: "/api/v1/previews/prv_fixture0007/open",
          url: "https://example.com/app",
          title: "App",
        },
      ],
    });
    client.setQueryData<FeedCache>(key, {
      pageParams: [undefined],
      pages: [page([], [resource])],
    });
    const get = () => client.getQueryData<FeedCache>(key)!;
    const removed = {
      ...resource,
      updatedAt: "2026-10-02T00:00:00Z",
      attachments: [],
    };
    applyStreamEntry(client, "agt_1", blockEntry(removed));
    expect(get().pages[0]!.entries).toEqual([]);
    expect(get().pages[0]!.threadLinks).toEqual([]);
    expect(get().resourceVersions?.[resource.id]).toBe(removed.updatedAt);
    // This ID has no loaded/shown/ordinary feed copy to guard its version.
    const afterRemoval = get();
    applyStreamEntry(client, "agt_1", blockEntry(resource));
    expect(get()).toBe(afterRemoval);
    // Authoritative refetch responses do not carry client revision metadata.
    client.setQueryData<FeedCache>(key, {
      pageParams: [undefined],
      pages: [page([])],
    });
    applyStreamEntry(client, "agt_1", blockEntry(resource));
    expect(get().pages[0]!.threadLinks).toEqual([]);
    const newer = { ...resource, updatedAt: "2026-10-03T00:00:00Z" };
    applyStreamEntry(client, "agt_1", blockEntry(newer));
    expect(get().pages[0]!.threadLinks).toEqual([newer]);
    expect(get().resourceVersions?.[resource.id]).toBe(newer.updatedAt);
    client.removeQueries({ queryKey: key, exact: true });
    expect(client.getQueryData(key)).toBeUndefined();
  });

  it("bounds revision metadata independently of resources and refetches ambiguous old events after eviction", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { structuralSharing: shareFeedCache } },
    });
    const key = streamFeedQueryKey("agt_1");
    client.setQueryData<FeedCache>(key, {
      pageParams: [undefined],
      pages: [page([])],
    });
    const get = () => client.getQueryData<FeedCache>(key)!;
    const resource = (id: string, minute: number) =>
      block({
        id,
        threadId: "old-host",
        updatedAt: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString(),
        attachments: [
          {
            type: "preview",
            previewId: "prv_fixture0008",
            port: 3000,
            path: "/",
            runnerLabel: null,
            openUrl: "/api/v1/previews/prv_fixture0008/open",
            url: `https://example.com/${id}`,
            title: id,
          },
        ],
      });
    for (let i = 0; i <= RESOURCE_VERSIONS_MAX; i++) {
      const posted = resource(`removed-${i}`, i * 2);
      applyStreamEntry(client, "agt_1", blockEntry(posted));
      applyStreamEntry(
        client,
        "agt_1",
        blockEntry({
          ...posted,
          attachments: [],
          updatedAt: new Date(
            Date.UTC(2026, 10, 1, 0, i * 2 + 1)
          ).toISOString(),
        })
      );
    }
    expect(Object.keys(get().resourceVersions!)).toHaveLength(
      RESOURCE_VERSIONS_MAX
    );
    expect(get().resourceVersions?.["removed-0"]).toBeUndefined();
    expect(get().resourceVersionFloor).toBeDefined();
    expect(get().pages[0]!.threadLinks).toEqual([]);
    const versions = get().resourceVersions;
    for (let i = 0; i < RESOURCE_VERSIONS_MAX + 1; i++)
      applyStreamEntry(
        client,
        "agt_1",
        blockEntry(
          block({
            id: `generic-${i}`,
            threadId: "old-host",
            attachments: [{ type: "link", url: `https://docs.test/${i}` }],
          })
        )
      );
    expect(get().resourceVersions).toBe(versions);
    // An evicted ID or previously unseen old resource may be a replay. It
    // cannot be patched in until a server snapshot confirms current state.
    const invalidate = vi.spyOn(client, "invalidateQueries");
    applyStreamEntry(client, "agt_1", blockEntry(resource("removed-0", 0)));
    expect(invalidate).toHaveBeenCalled();
    expect(get().pages[0]!.threadLinks).toEqual([]);
    invalidate.mockClear();
    const oldButValid = resource("old-valid", 0);
    applyStreamEntry(client, "agt_1", blockEntry(oldButValid));
    expect(invalidate).toHaveBeenCalled();
    expect(get().pages[0]!.threadLinks).toEqual([]);
    client.setQueryData<FeedCache>(key, {
      pageParams: [undefined],
      pages: [page([], [oldButValid])],
    });
    expect(get().pages[0]!.threadLinks).toEqual([oldButValid]);
    invalidate.mockClear();
    applyStreamEntry(client, "agt_1", blockEntry(oldButValid));
    expect(invalidate).not.toHaveBeenCalled();
    expect(Object.keys(get().resourceVersions!)).toHaveLength(
      RESOURCE_VERSIONS_MAX
    );
  });

  it("recovers thread resources arriving during first fetch and replaces them on reconnect", async () => {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let resolveFirst!: (value: StreamFeedResponse) => void;
    apiMock.mockReturnValueOnce(
      new Promise<StreamFeedResponse>((resolve) => {
        resolveFirst = resolve;
      })
    );
    const resource = block({
      id: "resource",
      threadId: "host",
      attachments: [
        {
          type: "preview",
          previewId: "prv_fixture0009",
          port: 3000,
          path: "/",
          runnerLabel: null,
          openUrl: "/api/v1/previews/prv_fixture0009/open",
          url: "https://example.com/app",
          title: "App",
        },
      ],
    });
    const { result } = renderHook(
      () => {
        useSSE("authenticated");
        return useStreamFeedSelect(
          "agt_1",
          (_entries, across) => across.threadLinks
        );
      },
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      }
    );
    await waitFor(() => expect(resolveFirst).toBeDefined());
    apiMock.mockResolvedValueOnce(page([], [resource]));
    act(() => applyStreamEntry(client, "agt_1", blockEntry(resource)));
    await act(async () => resolveFirst(page([])));
    await waitFor(() => expect(result.current.data).toEqual([resource]));
    apiMock.mockResolvedValue(page([]));
    act(() => FakeEventSource.instances[0].fail(false));
    act(() =>
      FakeEventSource.instances[0].emit({ type: "snapshot", agents: [] })
    );
    await waitFor(() => expect(result.current.data).toEqual([]));
  });
});
