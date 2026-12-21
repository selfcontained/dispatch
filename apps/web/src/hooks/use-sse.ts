import {
  applyPreviewEvent,
  broadcastPreviewEvent,
  broadcastPreviewRefresh,
  refreshPreviews,
} from "@/hooks/use-previews";
import { UI_STREAM_CONNECTION_QUERY_KEY } from "./use-ui-stream-connection";
import { refreshRunnerQueries } from "@/lib/runner-cache";
import { liveIdentityFields } from "./use-agent-tree";
import { isUserInputBlock, isFailedParentInput } from "@dispatch/shared";
import { useEffect } from "react";
import type {
  SharedUiEvent,
  StreamChangedEvent,
  StreamEntry,
  StreamEntryEvent,
  StreamReadEvent,
  StreamThreadResponse,
} from "@dispatch/shared";
import {
  type Query,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query";
import { useStore } from "jotai";
import {
  type Agent,
  type AuthState,
  type DiffStats,
  type FileItem,
} from "@/components/app/types";
import { agentDiffQueryKey } from "@/hooks/use-agent-diff";
import { MODEL_AVAILABILITY_MUTATION_KEY } from "@/hooks/use-model-availability";
import {
  applyStreamRead,
  bumpReplyCount,
  syncAcrossStream,
  isStaleResourceEvent,
  resourceEventNeedsRefetch,
  type FeedCache,
  LIVE_HEAD_ROWS,
  replaceThreadRoot,
  STREAM_QUERY_PREFIX,
  streamFeedFilters,
  setStreamFeedData,
  threadQueryKey,
  upsertFeedEntry,
  upsertThreadReply,
} from "@/hooks/use-stream";
import {
  recordTurnLabel,
  refreshTurnLabels,
} from "@/hooks/use-agent-turn-label";
import {
  upcomingSchedulesKey,
  scheduledMessagesKey,
} from "@/components/app/scheduled-messages";
import { updateComposerTurn } from "./use-composer-turn";
import { isTurnEntry } from "@/components/app/chat/turn/trace";
import {
  isOpenInput,
  INBOX_REVIEWS_QUERY_PREFIX,
  inboxReviewsQueryKey,
} from "@/hooks/use-inbox";
import { CHAT_UNREAD_QUERY_KEY } from "@/hooks/use-chat-unread-summary";
import { AGENT_REVIEWS_QUERY_KEY } from "@/hooks/use-agent-review-summary";
import { diffStatsQueryKey } from "@/hooks/use-agent-diff-stats";
import { FILE_ITEM_QUERY_PREFIX } from "@/hooks/use-files";
import { sortAgentsByCreatedAtDesc } from "@/lib/agent-sort";
import { recordSSEEvent, recordSSEReconnect } from "@/lib/energy-metrics";
import { showWebNotification } from "@/lib/web-notifications";
import { APP_SESSION_ID } from "@/lib/app-session";
import { announceAttentionToast } from "@/components/app/attention-toast";
import { playCueForIntent } from "@/lib/sound-cues";
import { soundCuesEnabledAtom } from "@/lib/store";
import {
  CACHED_RELEASE_INFO_QUERY_KEY,
  type ReleaseInfoSnapshot,
} from "@/hooks/use-cached-release-info";
import { MAC_APP_UPDATE_QUERY_KEY } from "@/hooks/use-mac-app-update";
import {
  clearEngineActionEvents,
  recordEngineActionEvent,
} from "@/hooks/use-engine-action";
import { engineStatusKey } from "@/hooks/use-engines";
import { pluginStatusKey } from "@/hooks/use-plugin-status";
import { runnerEnginesKey } from "@/hooks/use-runner-engines";

const routingPendingKey = (streamId: string) =>
  ["routing-pending", streamId] as const;

const snapshotListeners = new Set<() => void>();

/**
 * Subscribe to fresh SSE `snapshot` deliveries (initial connect or reconnect
 * after a server restart). Lets update flows react to server recovery with
 * zero polling.
 */
export function subscribeServerSnapshot(listener: () => void): () => void {
  snapshotListeners.add(listener);
  return () => {
    snapshotListeners.delete(listener);
  };
}

function invalidateCheckoutViews(client: QueryClient, agentId?: string) {
  for (const key of [
    "workspace-files",
    "agent-diff-content",
    "agent-diff-file",
    "agent-diff",
  ]) {
    void client.invalidateQueries({
      queryKey: agentId ? [key, agentId] : [key],
    });
  }
}

/** Backoff bounds for self-driven reconnects after a fatal EventSource error. */
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
/**
 * How long a connection must last before a delivered event counts as proof
 * that it is healthy.
 *
 * A delivered event on its own proves only that the *connect* succeeded: the
 * server writes the snapshot the moment it accepts the connection (see
 * `sendUiSnapshot` in apps/server/src/routes/agents/events-routes.ts, called
 * immediately after accept). Clearing the backoff on that lets a flapping
 * server pin every tab at the 1s floor forever — connect, snapshot, reset,
 * drop, repeat — so the cap never engages in the case it exists for.
 *
 * The reset stays keyed on a delivered event rather than a bare timer, so a
 * hung proxy holding the socket open without sending anything can't clear the
 * backoff either. Tradeoff: a connection that stays healthy but silent for its
 * whole life fails with an elevated delay (capped at MAX_RECONNECT_DELAY_MS,
 * and cleared on tab foreground) — acceptable for a stream this chatty.
 */
const STABLE_CONNECTION_MS = 10_000;
// The server emits a heartbeat every 20s. Allow three intervals before
// replacing a socket that WebKit left OPEN without delivering events.
const STREAM_SILENCE_TIMEOUT_MS = 60_000;

/**
 * The four members whose payloads differ from the server's declaration — see
 * `SharedUiEvent` in `@dispatch/shared` for why each one stays per side.
 * Every other member of the stream comes from that shared union.
 */
type UiEvent =
  | { type: "snapshot"; agents: Agent[] }
  | { type: "agent.upsert"; agent: Agent }
  | {
      type: "agent.diff_state_changed";
      agentId: string;
      diffStats: DiffStats | null;
    }
  | {
      type: "release.cached_info_changed";
      snapshot: ReleaseInfoSnapshot | null;
    }
  // The stream events are not in the shared union yet (packages/shared is
  // the server's to change); they ride the same SSE and are typed here.
  | StreamEntryEvent
  | StreamChangedEvent
  | StreamReadEvent
  | SharedUiEvent;

export function applyDiffStateChanged(
  queryClient: QueryClient,
  agentId: string,
  diffStats: DiffStats | null
): void {
  queryClient.setQueryData<DiffStats | null>(
    diffStatsQueryKey(agentId, true),
    diffStats
  );
  void queryClient.invalidateQueries({
    queryKey: diffStatsQueryKey(agentId, false),
    exact: true,
  });
  void queryClient.invalidateQueries({
    queryKey: agentDiffQueryKey(agentId),
  });
}

export function applyAgentUpsert(
  current: Agent[] | undefined,
  incoming: Agent
): Agent[] {
  if (!current) return [incoming];
  const index = current.findIndex((agent) => agent.id === incoming.id);
  if (index === -1) {
    return sortAgentsByCreatedAtDesc([incoming, ...current]);
  }

  const next = [...current];
  next[index] = incoming;
  return sortAgentsByCreatedAtDesc(next);
}

/**
 * The stream feed is composed server-side from several tables, so it is
 * invalidated on every event that touches one of its sources. Invalidation
 * only refetches a mounted feed, so this is free for every agent whose Chat
 * tab is not open.
 */
function invalidateStreamFeed(queryClient: QueryClient, agentId: string): void {
  void queryClient.invalidateQueries({
    ...streamFeedFilters(agentId),
  });
}

/**
 * Promises already given a follow-up invalidate once they settle: a dedupe
 * so a burst of entries arriving during the same in-flight first fetch does
 * not each attach their own continuation to it.
 */
const firstFetchFollowUps = new WeakSet<Promise<unknown>>();

/**
 * A query's very first fetch (no cached data yet) is in flight when an entry
 * arrives. `invalidateQueries` cannot rescue this one the way it rescues a
 * refetch: react-query's `Query#fetch` only cancels-and-restarts an
 * in-flight request when `state.data !== undefined` (see `query.js`,
 * `cancelRefetch` branch) — with no data yet, it just hands back the same
 * in-flight promise, so invalidating merely flags the query stale for
 * whenever it is next *observed* (a remount, a window focus), which may not
 * happen while the tab stays put on this agent. Wait for that promise to
 * settle instead — data will be defined by then, so an ordinary invalidate
 * can actually cancel-and-refetch — and invalidate once it does.
 */
function invalidateOnceFirstFetchSettles(
  queryClient: QueryClient,
  key: readonly unknown[]
): void {
  const promise = queryClient
    .getQueryCache()
    .find({ queryKey: key, exact: true })?.promise;
  if (!promise || firstFetchFollowUps.has(promise)) return;
  firstFetchFollowUps.add(promise);
  const onSettled = () => {
    void queryClient.invalidateQueries({ queryKey: key, exact: true });
  };
  promise.then(onSettled, onSettled);
}

/**
 * A live `agent.upsert` or `agent.deleted` delta arrived while `["agents"]`
 * has a GET in flight: that response may have read the database before the
 * change and would overwrite this delta when it settles. Reconcile without
 * seeding a cold cache from a partial delta.
 */
function reconcileInFlightAgentsFetch(queryClient: QueryClient): void {
  const state = queryClient.getQueryState<Agent[]>(["agents"]);
  if (state?.fetchStatus !== "fetching") return;
  if (state.data === undefined) {
    invalidateOnceFirstFetchSettles(queryClient, ["agents"]);
  } else {
    void queryClient.invalidateQueries({ queryKey: ["agents"], exact: true });
  }
}

/** The fastest a busy stream's events may refetch one feed. */
export const FEED_ENTRY_REFETCH_MS = 1_000;

/**
 * Feeds with a throttled refetch scheduled, and when each last ran one.
 * Keyed by the query object, so a feed React Query garbage-collects or
 * removes takes its bookkeeping with it.
 */
const scheduledFeedRefetches = new WeakSet<Query>();
const lastFeedRefetchAt = new WeakMap<Query, number>();

/**
 * An entry arrived while this feed (with data) is fetching, and that fetch
 * may not include it: refetch once more after it, at most once per
 * `FEED_ENTRY_REFETCH_MS`. The fetch in flight is never cancelled. A busy
 * turn republishes its block on every step; restarting the fetch on each
 * one cancelled every response before it landed, so the feed showed
 * nothing new — the person's own post included — until the agent went
 * quiet. Entries that arrive while the feed is idle are still patched in
 * at once; only this fallback is throttled.
 */
function refetchFeedAfterEntry(
  queryClient: QueryClient,
  key: readonly unknown[]
): void {
  const cache = queryClient.getQueryCache();
  const owner = cache.find({ queryKey: key, exact: true });
  if (!owner || scheduledFeedRefetches.has(owner)) return;
  scheduledFeedRefetches.add(owner);
  let awaited: Promise<unknown> | undefined;
  const run = () => {
    // Removed meanwhile: nothing left to refresh, and no query to recreate.
    if (cache.find({ queryKey: key, exact: true }) !== owner) {
      scheduledFeedRefetches.delete(owner);
      return;
    }
    // Another fetch started meanwhile (focus, interval): it may predate
    // the entries, so wait it out rather than share its answer. Never the
    // same promise twice: a settled one would spin.
    const inFlight = owner.promise;
    if (
      owner.state.fetchStatus === "fetching" &&
      inFlight &&
      inFlight !== awaited
    ) {
      awaited = inFlight;
      inFlight.then(run, run);
      return;
    }
    const wait =
      (lastFeedRefetchAt.get(owner) ?? 0) + FEED_ENTRY_REFETCH_MS - Date.now();
    if (wait > 0) {
      setTimeout(run, wait);
      return;
    }
    scheduledFeedRefetches.delete(owner);
    lastFeedRefetchAt.set(owner, Date.now());
    void queryClient.invalidateQueries({ queryKey: key, exact: true });
  };
  run();
}

/** Protect a thread patch from an older in-flight server snapshot. */
function reconcileThreadEntry(
  queryClient: QueryClient,
  key: readonly unknown[],
  update: (
    old: StreamThreadResponse | undefined
  ) => StreamThreadResponse | undefined
): void {
  const state = queryClient.getQueryState<StreamThreadResponse>(key);
  if (state?.fetchStatus === "fetching") {
    if (state.data === undefined) {
      invalidateOnceFirstFetchSettles(queryClient, key);
    } else {
      void queryClient.invalidateQueries({ queryKey: key, exact: true });
    }
    return;
  }
  queryClient.setQueryData<StreamThreadResponse>(key, update);
}

/** Reviews have independent pagination; refetch their authoritative projection.
 * Protect the first fetch from swallowing an event that arrived mid-request. */
function invalidateInboxReviews(
  queryClient: QueryClient,
  rootId?: string
): void {
  for (const query of queryClient.getQueryCache().findAll({
    queryKey:
      rootId === undefined
        ? INBOX_REVIEWS_QUERY_PREFIX
        : inboxReviewsQueryKey(rootId),
  })) {
    if (
      query.state.fetchStatus === "fetching" &&
      query.state.data === undefined
    ) {
      invalidateOnceFirstFetchSettles(queryClient, query.queryKey);
    } else {
      void queryClient.invalidateQueries({
        queryKey: query.queryKey,
        exact: true,
      });
    }
  }
}

function invalidateReviewSummary(queryClient: QueryClient): void {
  const state = queryClient.getQueryState(AGENT_REVIEWS_QUERY_KEY);
  if (state?.fetchStatus === "fetching" && state.data === undefined) {
    invalidateOnceFirstFetchSettles(queryClient, AGENT_REVIEWS_QUERY_KEY);
  } else {
    void queryClient.invalidateQueries({ queryKey: AGENT_REVIEWS_QUERY_KEY });
  }
}

/**
 * A `stream.entry` event: one feed row, put straight into the cached pages.
 * Falls back to the refetch when there is no place for it — the entry is
 * older than the loaded head — or when a fetch is already in flight
 * (including the feed's very first load), whose result would otherwise
 * overwrite the patch with a snapshot that may or may not include the row.
 * A feed with no query mounted at all has nothing to patch or invalidate;
 * whenever it is next fetched, that fetch will carry the row.
 *
 * Replies update their threads and reply counts. User-directed questions
 * and forms also appear in the main feed under the same block ID.
 */
export function applyStreamEntry(
  queryClient: QueryClient,
  agentId: string,
  entry: StreamEntry
): void {
  if (entry.block.streamId !== agentId) return;
  updateComposerTurn(queryClient, entry);
  const feeds = queryClient.getQueryCache().findAll(streamFeedFilters(agentId));
  if (entry.type === "block" && entry.block.threadId !== null) {
    const reply = entry.block;
    reconcileThreadEntry(
      queryClient,
      threadQueryKey(agentId, reply.threadId),
      (old) => upsertThreadReply(old, reply)
    );
    // A block that opens a thread of its own (a finding, a review on a
    // card) is also that thread's root.
    reconcileThreadEntry(
      queryClient,
      threadQueryKey(agentId, reply.id),
      (old) => replaceThreadRoot(old, reply)
    );
    for (const feed of feeds) {
      if (isStaleResourceEvent(feed.state.data as FeedCache | undefined, reply))
        continue;
      if (
        resourceEventNeedsRefetch(
          feed.state.data as FeedCache | undefined,
          reply
        )
      ) {
        invalidateStreamFeed(queryClient, agentId);
        continue;
      }
      const scope =
        feed.queryKey[2] === "launch-replies"
          ? (feed.queryKey[3] as boolean | string)
          : false;
      queryClient.setQueryData<FeedCache>(feed.queryKey, (old) =>
        syncAcrossStream(bumpReplyCount(old, reply), reply, scope)
      );
      // Replies may return below without becoming rows. They still need a
      // fresh first-page collection if an in-flight snapshot wins the race.
      if (feed.state.fetchStatus === "fetching") {
        if (feed.state.data === undefined)
          invalidateOnceFirstFetchSettles(queryClient, feed.queryKey);
        else refetchFeedAfterEntry(queryClient, feed.queryKey);
      }
    }
    const showReview = reply.kind === "review";
    const alreadyListed =
      (reply.kind === "question" || reply.kind === "form") &&
      reply.data.parentHandled === true &&
      feeds.some((feed) =>
        (feed.state.data as FeedCache | undefined)?.pages.some((page) =>
          page.entries.some((row) => row.id === reply.id)
        )
      );
    if (
      !entry.launchThread &&
      !isUserInputBlock(reply) &&
      !isFailedParentInput(reply) &&
      !showReview &&
      !alreadyListed
    )
      return;
  }
  if (entry.type === "block") {
    // The panel shows a thread's root too; keep it in step with the feed.
    reconcileThreadEntry(
      queryClient,
      threadQueryKey(agentId, entry.block.id),
      (old) => replaceThreadRoot(old, entry.block)
    );
  }
  for (const feed of feeds) {
    const scope =
      feed.queryKey[2] === "launch-replies" ? feed.queryKey[3] : false;
    if (
      entry.launchThread &&
      entry.block.kind !== "review" &&
      !isUserInputBlock(entry.block) &&
      !isFailedParentInput(entry.block)
    ) {
      if (
        !scope ||
        (typeof scope === "string" && entry.launchAgentId !== scope)
      )
        continue;
    }
    applyFeedEntry(queryClient, agentId, feed.queryKey, entry);
  }
}

function applyFeedEntry(
  queryClient: QueryClient,
  agentId: string,
  key: readonly unknown[],
  entry: StreamEntry
): void {
  const state = queryClient.getQueryState<FeedCache>(key);
  if (!state || isStaleResourceEvent(state.data, entry.block)) return;
  if (resourceEventNeedsRefetch(state.data, entry.block)) {
    invalidateStreamFeed(queryClient, agentId);
    return;
  }
  // A fetch in flight (the feed's first load, or a refetch) may already have
  // read the row's earlier version from the DB, or may resolve before this
  // event's write is visible there — either way its response won't reflect
  // this entry. Checked before `state.data`: the very first fetch has no
  // data yet, and previously fell through the guard below with nothing to
  // invalidate it later.
  if (state.fetchStatus === "fetching") {
    if (state.data === undefined) {
      invalidateOnceFirstFetchSettles(queryClient, key);
    } else {
      refetchFeedAfterEntry(queryClient, key);
    }
    return;
  }
  if (!state.data) return;
  const result = upsertFeedEntry(
    syncAcrossStream(
      state.data,
      entry.block,
      key[2] === "launch-replies" ? (key[3] as boolean | string) : false
    )!,
    entry
  );
  if (!result.placed) {
    invalidateStreamFeed(queryClient, agentId);
    return;
  }
  if (result.cache !== state.data) queryClient.setQueryData(key, result.cache);
  // Live rows pile onto the newest page; past the bound, one refetch folds
  // them back into pages of the configured size.
  if (result.cache.pages[0]!.entries.length > LIVE_HEAD_ROWS) {
    invalidateStreamFeed(queryClient, agentId);
  }
}

export function useSSE(authState: AuthState): void {
  const queryClient = useQueryClient();
  const jotaiStore = useStore();
  useEffect(() => {
    // EventSource only auto-reconnects after *transient* failures. A fatal
    // one (non-200 response, wrong content-type — e.g. hitting the server
    // mid-restart) moves it to CLOSED permanently, and nothing here noticed:
    // the dead instance stayed put, so `openSSE` early-returned forever and a
    // visible tab silently lost every realtime update. We drive our own capped
    // backoff for that case.
    //
    // The connection and its backoff are one state machine, so they share one
    // lifetime: all of it is effect-scoped and torn down together. Nothing
    // here is read during render, so none of it needs to be a ref.
    let source: EventSource | null = null;
    let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    /** When the current connection last established — or, before it has
     *  opened, when we started attempting it. */
    let connectionAliveSince = 0;
    /** Turn blocks whose arrival has already refetched the unread badges. */
    const countedTurns = new Set<string>();
    const soundedEvents = new Set<string>();

    const handleSSEMessage = (event: MessageEvent) => {
      try {
        recordSSEEvent();
        const payload = JSON.parse(event.data) as UiEvent;

        if (payload.type === "heartbeat") return;

        if (payload.type === "routing.pending") {
          const queryKey = routingPendingKey(payload.streamId);
          void queryClient.cancelQueries({ queryKey });
          queryClient.setQueryData(queryKey, { pending: payload.pending });
          return;
        }
        if (payload.type === "routing.metadata_changed") {
          for (const query of queryClient.getQueryCache().findAll({
            queryKey: ["message-metadata", payload.streamId],
          })) {
            if (
              query.state.fetchStatus === "fetching" &&
              query.state.data === undefined
            )
              invalidateOnceFirstFetchSettles(queryClient, query.queryKey);
          }
          void queryClient.invalidateQueries({
            queryKey: ["message-metadata", payload.streamId],
          });
          void queryClient.invalidateQueries({
            queryKey: ["routing-experiment-settings"],
          });
          return;
        }
        if (payload.type === "routing.config_changed") {
          queryClient.setQueriesData(
            { queryKey: ["routing-pending"] },
            { pending: [] }
          );
          void queryClient.invalidateQueries({ queryKey: ["routing-pending"] });
          void queryClient.invalidateQueries({
            queryKey: ["routing-experiment-settings"],
          });
          return;
        }
        if (payload.type === "snapshot") {
          void queryClient.invalidateQueries({ queryKey: ["history"] });
          for (const query of queryClient.getQueryCache().findAll({
            queryKey: ["message-metadata"],
          })) {
            if (
              query.state.fetchStatus === "fetching" &&
              query.state.data === undefined
            )
              invalidateOnceFirstFetchSettles(queryClient, query.queryKey);
          }
          void queryClient.invalidateQueries({
            queryKey: ["message-metadata"],
          });
          void queryClient.invalidateQueries({ queryKey: ["routing-pending"] });
          void queryClient.invalidateQueries({
            queryKey: ["routing-experiment-settings"],
          });
          // Cancel any in-flight `GET /api/v1/agents` (such as the initial
          // mount fetch) before writing the authoritative snapshot so a stale
          // response cannot settle later and overwrite newer agent state.
          void queryClient.cancelQueries({ queryKey: ["agents"], exact: true });
          queryClient.setQueryData<Agent[]>(
            ["agents"],
            sortAgentsByCreatedAtDesc(payload.agents)
          );
          invalidateCheckoutViews(queryClient);
          // A snapshot means a fresh SSE connection (initial or reconnect).
          // Invalidate the queries that aren't carried in the snapshot
          // payload — jobs and the cached release info — so they refetch.
          // Without this, a tab that was hidden/disconnected during a
          // `release.cached_info_changed` event would keep stale release
          // state forever (the query has staleTime: Infinity).
          void queryClient.invalidateQueries({
            queryKey: ["agent-pull-requests"],
          });
          void queryClient.invalidateQueries({ queryKey: ["jobs"] });
          void queryClient.invalidateQueries({ queryKey: ["templates"] });
          void queryClient.invalidateQueries({ queryKey: ["projects"] });
          void queryClient.invalidateQueries({ queryKey: ["brain"] });
          void queryClient.invalidateQueries({ queryKey: ["tasks"] });
          void queryClient.invalidateQueries({ queryKey: ["agent-models"] });
          void queryClient.invalidateQueries({ queryKey: ["agent-identity"] });
          void queryClient.invalidateQueries({
            queryKey: ["codex-auto-reset"],
          });
          void queryClient.invalidateQueries({
            queryKey: CACHED_RELEASE_INFO_QUERY_KEY,
          });
          void queryClient.invalidateQueries({
            queryKey: MAC_APP_UPDATE_QUERY_KEY,
          });
          void queryClient.invalidateQueries({
            queryKey: ["release", "app-version"],
          });
          clearEngineActionEvents(queryClient);
          void queryClient.invalidateQueries({
            queryKey: CHAT_UNREAD_QUERY_KEY,
          });
          invalidateReviewSummary(queryClient);
          invalidateInboxReviews(queryClient);
          // `stream.changed` is not replayed after a gap, so every mounted
          // feed, thread and composer refetches on (re)connect — otherwise an
          // open Chat tab keeps missing whatever landed while the stream was
          // down. Prefix match: one key per agent.
          void queryClient.invalidateQueries({ queryKey: STREAM_QUERY_PREFIX });
          void queryClient.invalidateQueries({ queryKey: ["agent-preview"] });
          // Preview events are not replayed either: re-read metadata, and
          // wake again any pane that was waiting on its runner.
          refreshPreviews(queryClient);
          broadcastPreviewRefresh();
          // The sidebar's running-step labels missed the same steps.
          refreshTurnLabels(queryClient);
          void queryClient.invalidateQueries({
            queryKey: upcomingSchedulesKey,
          });
          for (const listener of snapshotListeners) listener();
          return;
        }

        if (payload.type === "agent.upsert") {
          queryClient.setQueryData<import("./use-agent-tree").AgentIdentity>(
            ["agent-identity", payload.agent.id],
            (old) =>
              old
                ? {
                    ...old,
                    ...liveIdentityFields(payload.agent),
                    archived: false,
                  }
                : old
          );
          queryClient.setQueryData<Agent[]>(["agents"], (old) =>
            // A delta is not a complete list. Seeding the cold cache here
            // makes routing treat every other agent as missing before the
            // initial REST response or SSE snapshot arrives.
            old ? applyAgentUpsert(old, payload.agent) : undefined
          );
          reconcileInFlightAgentsFetch(queryClient);
          return;
        }

        if (payload.type === "agent.tool_invoked") {
          // Nothing in the column moves on a tool call; the turn's own
          // activity line covers it once the stream row lands.
          return;
        }

        if (payload.type === "stream.entry") {
          // Updates may remove the last preview, and children may post in a
          // parent stream: refresh by author even when no preview remains.
          if (payload.entry.block.author.kind === "agent") {
            void queryClient.invalidateQueries({
              queryKey: ["agent-preview", payload.entry.block.author.agentId],
            });
          }
          applyStreamEntry(queryClient, payload.agentId, payload.entry);
          recordTurnLabel(queryClient, payload.entry);
          if (
            payload.entry.type === "block" &&
            payload.entry.block.kind === "text" &&
            payload.entry.block.data?.scheduledMessageId
          ) {
            void queryClient.invalidateQueries({
              queryKey: upcomingSchedulesKey,
            });
            void queryClient.invalidateQueries({
              queryKey: scheduledMessagesKey(payload.agentId),
            });
          }
          if (jotaiStore.get(soundCuesEnabledAtom)) {
            const entry = payload.entry;
            const cue =
              isTurnEntry(entry) &&
              entry.block.turn.settled &&
              entry.block.turn.error &&
              !entry.block.turn.interrupted
                ? { key: `error:${entry.block.id}`, intent: "blocked" as const }
                : entry.type === "block" && isOpenInput(entry.block)
                  ? {
                      key: `input:${entry.block.id}`,
                      intent: "waiting_user" as const,
                    }
                  : null;
            if (cue && !soundedEvents.has(cue.key)) {
              soundedEvents.add(cue.key);
              playCueForIntent(cue.intent);
            }
          }
          // Only an agent's post for people can move the sidebar's unread
          // badges. A turn's block is republished on every step, but only
          // its first appearance adds to the count.
          const block =
            payload.entry.type === "block" ? payload.entry.block : null;
          if (
            block &&
            (block.kind === "review" ||
              block.kind === "finding" ||
              block.blocks?.some((shown) => shown.kind === "review"))
          ) {
            invalidateReviewSummary(queryClient);
            // Agent reviews live at the reviewer’s home, but the recipient’s
            // Inbox also reads them. Shown reviews can have their own recipient.
            const roots = new Set([payload.agentId]);
            for (const review of [block, ...(block.blocks ?? [])]) {
              if (
                (review.kind === "review" || review.kind === "finding") &&
                review.toAgentId
              )
                roots.add(review.toAgentId);
            }
            for (const root of roots) invalidateInboxReviews(queryClient, root);
          }
          // Closing an ask changes the agent's derived Waiting activity.
          // The stream row updates the card, but the sidebar agent cache
          // needs a fresh agent projection to clear that status immediately.
          if (
            (block?.kind === "question" ||
              block?.kind === "form" ||
              block?.kind === "secret") &&
            block.state?.cancellation !== undefined
          ) {
            void queryClient.invalidateQueries({ queryKey: ["agents"] });
          }
          if (
            block !== null &&
            block.author.kind === "agent" &&
            block.toAgentId === null &&
            !(block.kind === "text" && block.data?.backgroundTurn) &&
            (block.turn === undefined || !countedTurns.has(block.id))
          ) {
            if (block.turn !== undefined) countedTurns.add(block.id);
            void queryClient.invalidateQueries({
              queryKey: CHAT_UNREAD_QUERY_KEY,
            });
          }
          return;
        }

        if (payload.type === "stream.read") {
          setStreamFeedData(queryClient, payload.agentId, (old) =>
            applyStreamRead(old, payload.unreadCount, {
              readAt: payload.readAt,
              upToAt: payload.upToAt,
            })
          );
          void queryClient.invalidateQueries({
            queryKey: CHAT_UNREAD_QUERY_KEY,
          });
          return;
        }

        if (payload.type === "stream.changed") {
          void queryClient.invalidateQueries({ queryKey: ["agent-preview"] });
          invalidateStreamFeed(queryClient, payload.agentId);
          // This event carries no block/addressee (including removals), so
          // refresh recipient Inboxes too rather than guessing from cached rows.
          invalidateInboxReviews(queryClient);
          void queryClient.invalidateQueries({
            queryKey: [...STREAM_QUERY_PREFIX, payload.agentId, "thread"],
          });
          void queryClient.invalidateQueries({
            queryKey: CHAT_UNREAD_QUERY_KEY,
          });
          return;
        }

        if (payload.type === "agent.pull_requests_changed") {
          void queryClient.cancelQueries({
            queryKey: ["agent-pull-requests", payload.agentId],
          });
          queryClient.setQueryData(["agent-pull-requests", payload.agentId], {
            pullRequests: payload.pullRequests,
          });
          return;
        }

        if (payload.type === "agent.checkout_changed") {
          invalidateCheckoutViews(queryClient, payload.agentId);
          return;
        }
        if (payload.type === "agent.diff_state_changed") {
          applyDiffStateChanged(
            queryClient,
            payload.agentId,
            payload.diffStats
          );
          return;
        }

        if (payload.type === "agent.deleted") {
          void queryClient.invalidateQueries({
            queryKey: ["attention-history"],
          });
          queryClient.setQueryData<Agent[]>(["agents"], (old) =>
            old?.filter((a) => a.id !== payload.agentId)
          );
          reconcileInFlightAgentsFetch(queryClient);
          // Archival removes the live row; passive identities must switch to
          // readable history immediately, even while a cached identity is fresh.
          queryClient.setQueryData<import("./use-agent-tree").AgentIdentity>(
            ["agent-identity", payload.agentId],
            (old) => (old ? { ...old, archived: true } : undefined)
          );
          void queryClient.invalidateQueries({
            queryKey: ["agent-identity", payload.agentId],
            exact: true,
          });
          // An archived reviewer's outcome keeps counting on its parent's
          // card, flagged archived; the cached entry still says live.
          invalidateReviewSummary(queryClient);
          void queryClient.invalidateQueries({
            queryKey: ["history", "agents"],
          });
          return;
        }

        if (payload.type === "archive_cleanup.changed") {
          void queryClient.invalidateQueries({
            queryKey: ["history", "agents"],
          });
          void queryClient.invalidateQueries({
            queryKey: ["history", "agent", payload.agentId],
            exact: true,
          });
          return;
        }

        if (payload.type === "files.changed") {
          void queryClient.invalidateQueries({
            queryKey: ["files", payload.agentId],
            exact: true,
          });
          void queryClient.invalidateQueries({
            queryKey: FILE_ITEM_QUERY_PREFIX,
          });
          invalidateStreamFeed(queryClient, payload.agentId);
          return;
        }

        if (payload.type === "files.seen") {
          const seen = new Set(payload.keys);
          queryClient.setQueryData<FileItem[]>(
            ["files", payload.agentId],
            (old) =>
              old?.map((file) =>
                seen.has(`${file.name}:${file.updatedAt}`) && !file.seen
                  ? { ...file, seen: true }
                  : file
              )
          );
          return;
        }

        if (payload.type === "job.changed") {
          void queryClient.invalidateQueries({ queryKey: ["jobs"] });
          // A job agent is announced before its run is attached. Refetch so
          // the sidebar receives its loop iteration metadata immediately.
          void queryClient.invalidateQueries({ queryKey: ["agents"] });
          return;
        }

        if (payload.type === "project.changed") {
          for (const key of ["projects", "agents", "templates", "jobs"])
            void queryClient.invalidateQueries({ queryKey: [key] });
        }
        if (payload.type === "template.changed") {
          void queryClient.invalidateQueries({ queryKey: ["jobs"] });
          void queryClient.invalidateQueries({ queryKey: ["templates"] });
          return;
        }

        if (payload.type === "agent_models.changed") {
          // Mid-save the cache is ahead of the server, and a read would undo
          // the toggles still queued. The last save reads the catalog again.
          if (
            !queryClient.isMutating({
              mutationKey: MODEL_AVAILABILITY_MUTATION_KEY,
            })
          )
            void queryClient.invalidateQueries({ queryKey: ["agent-models"] });
          // A running agent's model choices follow the same filter.
          void queryClient.invalidateQueries({ queryKey: ["agent-config"] });
          return;
        }

        if (payload.type === "brain.changed") {
          void queryClient.invalidateQueries({ queryKey: ["brain"] });
          return;
        }

        if (payload.type === "task.changed") {
          void queryClient.invalidateQueries({ queryKey: ["tasks"] });
          return;
        }

        if (payload.type === "runners.changed") {
          refreshRunnerQueries(queryClient, payload.snapshot);
          // A connection or update (not a report) changes preview
          // availability and labels for every card and pane.
          if (payload.snapshot === undefined) {
            refreshPreviews(queryClient);
            broadcastPreviewRefresh();
          }
          return;
        }
        if (
          payload.type === "preview.updated" ||
          payload.type === "preview.closed"
        ) {
          applyPreviewEvent(queryClient, payload);
          broadcastPreviewEvent(payload);
          return;
        }
        if (payload.type === "engine_action.changed") {
          recordEngineActionEvent(queryClient, payload);
          if (payload.phase === "done" || payload.phase === "failed") {
            const scope = { runnerId: payload.runnerId };
            void queryClient.invalidateQueries({
              queryKey: engineStatusKey(scope),
            });
            void queryClient.invalidateQueries({
              queryKey: runnerEnginesKey(scope),
            });
            void queryClient.invalidateQueries({
              queryKey: pluginStatusKey(scope),
            });
          }
          return;
        }
        if (payload.type === "usage_plans.changed") {
          void queryClient.invalidateQueries({ queryKey: ["usage-plans"] });
          return;
        }
        if (payload.type === "codex_auto_reset.changed") {
          void queryClient.invalidateQueries({
            queryKey: ["codex-auto-reset"],
          });
          return;
        }

        if (payload.type === "attention.history_changed") {
          void queryClient.invalidateQueries({
            queryKey: ["attention-history"],
          });
          return;
        }
        if (payload.type === "attention.toast") {
          void queryClient.invalidateQueries({
            queryKey: ["attention-history"],
          });
          announceAttentionToast(payload);
          return;
        }

        if (payload.type === "notification") {
          const shown = showWebNotification(payload);
          if (shown) {
            void fetch("/api/v1/notifications/ack", {
              method: "POST",
              credentials: "include",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ notificationId: payload.notificationId }),
              keepalive: true,
            }).catch(() => {});
          }
          return;
        }

        if (payload.type === "mac_app.update_changed") {
          queryClient.setQueryData(MAC_APP_UPDATE_QUERY_KEY, payload.update);
          return;
        }

        if (payload.type === "release.cached_info_changed") {
          queryClient.setQueryData(CACHED_RELEASE_INFO_QUERY_KEY, {
            snapshot: payload.snapshot,
          });
          return;
        }
      } catch {}
    };

    const cancelReconnect = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const cancelWatchdog = () => {
      if (watchdogTimer !== null) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };

    const armWatchdog = () => {
      cancelWatchdog();
      watchdogTimer = setTimeout(() => {
        watchdogTimer = null;
        if (!source) return;
        source.close();
        source = null;
        queryClient.setQueryData(
          UI_STREAM_CONNECTION_QUERY_KEY,
          "disconnected"
        );
        recordSSEReconnect();
        if (!document.hidden) scheduleReconnect();
      }, STREAM_SILENCE_TIMEOUT_MS);
    };

    /** A delivered event clears the backoff, but only once the connection has
     *  proven it can last — see STABLE_CONNECTION_MS. */
    const noteStreamActivity = () => {
      if (Date.now() - connectionAliveSince >= STABLE_CONNECTION_MS) {
        reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
      }
    };

    const scheduleReconnect = () => {
      if (reconnectTimer !== null) return;
      const delay = reconnectDelayMs;
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (document.hidden) return;
        openSSE();
      }, delay);
    };

    const openSSE = () => {
      // A live source and a pending retry are mutually exclusive: a retry is
      // only ever scheduled after the source is dropped.
      if (source) return;
      cancelReconnect();
      const opened = new EventSource(
        `/api/v1/events?session=${encodeURIComponent(APP_SESSION_ID)}`,
        {
          withCredentials: true,
        }
      );
      // No `open` yet, so measure from the attempt. Generous by the
      // establishment latency, but never 0 — a zero here would make the
      // staleness check trivially true and silently clear the backoff.
      connectionAliveSince = Date.now();
      source = opened;
      armWatchdog();
      // `open` fires on every establishment, including the browser's own
      // internal retries after a transient drop. Those never re-run `openSSE`,
      // so without this the gate would measure the age of the *instance*
      // rather than of the connection, and a connect-time snapshot delivered
      // by an internal retry would clear the backoff — the exact event the
      // gate exists to discount.
      opened.onopen = () => {
        if (source !== opened) return;
        queryClient.setQueryData(UI_STREAM_CONNECTION_QUERY_KEY, "connected");
        refreshRunnerQueries(queryClient);
        connectionAliveSince = Date.now();
      };
      opened.onmessage = (event) => {
        if (source !== opened) return;
        queryClient.setQueryData(UI_STREAM_CONNECTION_QUERY_KEY, "connected");
        armWatchdog();
        noteStreamActivity();
        handleSSEMessage(event);
      };
      opened.onerror = () => {
        if (source !== opened) return;
        queryClient.setQueryData(
          UI_STREAM_CONNECTION_QUERY_KEY,
          "disconnected"
        );
        queryClient.setQueriesData(
          { queryKey: ["routing-pending"] },
          { pending: [] }
        );
        recordSSEReconnect();
        // CONNECTING means the browser is retrying on its own — leave it be.
        // CLOSED means it has given up; the instance is dead, so drop it and
        // retry ourselves.
        if (opened.readyState !== EventSource.CLOSED) return;
        opened.close();
        // `close()` aborts queued dispatches, so a replaced instance can't
        // reach here in a conformant browser. Keep the whole branch behind the
        // identity check anyway: scheduling a retry beside a live connection
        // would double the delay for nothing.
        if (source !== opened) return;
        source = null;
        cancelWatchdog();
        scheduleReconnect();
      };
    };

    const closeSSE = () => {
      cancelReconnect();
      cancelWatchdog();
      if (source) {
        source.close();
        source = null;
      }
    };

    if (!document.hidden && authState === "authenticated") {
      openSSE();
    }

    const catchUp = () => {
      reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
      openSSE();
      // Catch up immediately even if the new connection cannot deliver its snapshot.
      invalidateInboxReviews(queryClient);
      void queryClient.invalidateQueries({ queryKey: STREAM_QUERY_PREFIX });
    };

    const onVisChange = () => {
      if (document.hidden || authState !== "authenticated") {
        closeSSE();
      } else {
        // Foregrounding is a fresh start — don't inherit a backed-off delay
        // from whatever killed the previous connection.
        catchUp();
      }
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (document.hidden || authState !== "authenticated") return;
      // A BFCache-restored page may retain a stale OPEN EventSource without
      // a visibility transition. Replace it rather than waiting for silence.
      if (event.persisted) closeSSE();
      catchUp();
    };

    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisChange);

    return () => {
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisChange);
      closeSSE();
    };
  }, [authState, queryClient, jotaiStore]);
}
