/**
 * Dispatch-managed previews: authoritative metadata (non-waking, batched),
 * the waking session a pane loads its frame from, and the cache updates the
 * event stream applies to both.
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import {
  isPreviewId,
  type PreviewBatchResponse,
  type PreviewMetadata,
  type PreviewSessionResponse,
  type PreviewUiEvent,
} from "@dispatch/shared";
import { api } from "@/lib/api";

export const PREVIEW_QUERY_PREFIX = ["preview"] as const;
export const PREVIEW_SESSION_QUERY_PREFIX = ["preview-session"] as const;
/** The last proxy answer this tab saw, shared by every preview card. */
export const PREVIEW_PROXY_QUERY_KEY = ["preview-proxy"] as const;

export const previewQueryKey = (id: string) =>
  [...PREVIEW_QUERY_PREFIX, id] as const;
export const previewSessionQueryKey = (id: string) =>
  [...PREVIEW_SESSION_QUERY_PREFIX, id] as const;

/** The batch route answers at most this many ids. */
const BATCH_MAX = 50;

type Waiter = {
  resolve: (preview: PreviewMetadata | null) => void;
  reject: (error: unknown) => void;
};
let pending = new Map<string, Waiter[]>();
let scheduled = false;

async function flush() {
  scheduled = false;
  const batch = pending;
  pending = new Map();
  const ids = [...batch.keys()];
  for (let start = 0; start < ids.length; start += BATCH_MAX) {
    const chunk = ids.slice(start, start + BATCH_MAX);
    try {
      const { previews } = await api<PreviewBatchResponse>(
        `/api/v1/previews?ids=${chunk.map(encodeURIComponent).join(",")}`
      );
      // Unknown, invalid or hidden ids are omitted: none of them can be shown.
      for (const id of chunk)
        for (const waiter of batch.get(id)!)
          waiter.resolve(previews[id] ?? null);
    } catch (error) {
      for (const id of chunk)
        for (const waiter of batch.get(id)!) waiter.reject(error);
    }
  }
}

/**
 * Closing a previewId is terminal. Ids this tab has seen close, per client,
 * so a read or wake that was in flight when the close arrived (or a late,
 * out-of-order `preview.updated`) can never put it back to open.
 */
type Terminal = {
  /** Ids seen closed. */
  closed: Set<string>;
  /** Ids closed or read back as gone (`null`): never shown again. */
  hidden: Set<string>;
  version: number;
  listeners: Set<() => void>;
};
const terminalByClient = new WeakMap<QueryClient, Terminal>();

/** Outlives the query cache: a garbage-collected query forgets nothing. */
function terminal(client: QueryClient): Terminal {
  let state = terminalByClient.get(client);
  if (!state) {
    state = {
      closed: new Set(),
      hidden: new Set(),
      version: 0,
      listeners: new Set(),
    };
    terminalByClient.set(client, state);
  }
  return state;
}

function closedIds(client: QueryClient): Set<string> {
  return terminal(client).closed;
}

function hide(client: QueryClient, id: string): void {
  const state = terminal(client);
  if (state.hidden.has(id)) return;
  state.hidden.add(id);
  state.version++;
  for (const listener of [...state.listeners]) listener();
}

function markClosed(client: QueryClient, id: string): void {
  closedIds(client).add(id);
  hide(client, id);
}

/** Metadata as this tab must show it: closed stays closed. */
function settledMetadata(
  client: QueryClient,
  preview: PreviewMetadata
): PreviewMetadata {
  if (preview.status === "closed") {
    markClosed(client, preview.id);
    return preview;
  }
  return closedIds(client).has(preview.id) ? closedMetadata(preview) : preview;
}

/**
 * A query whose first fetch is in flight ignores `invalidateQueries` (with
 * no data yet react-query hands back the same request). Invalidate once that
 * request settles as well, so the answer it brings is not the last word.
 */
function invalidateAfterInFlight(
  client: QueryClient,
  key: readonly unknown[]
): void {
  const query = client.getQueryCache().find({ queryKey: key, exact: true });
  const promise = query?.promise;
  if (query && query.state.fetchStatus === "fetching" && promise) {
    const again = () =>
      void client.invalidateQueries({ queryKey: key, exact: true });
    promise.then(again, again);
  }
  void client.invalidateQueries({ queryKey: key, exact: true });
}

/** Every card on screen shares one non-waking read per tick. */
export function loadPreview(id: string): Promise<PreviewMetadata | null> {
  return new Promise((resolve, reject) => {
    const waiters = pending.get(id) ?? [];
    waiters.push({ resolve, reject });
    pending.set(id, waiters);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => void flush());
    }
  });
}

/** Live metadata for a preview; `null` once it can no longer be shown. */
export function usePreview(
  id: string | undefined,
  options: { refetchInterval?: number } = {}
) {
  const client = useQueryClient();
  return useQuery({
    queryKey: previewQueryKey(id ?? ""),
    queryFn: async () => {
      const preview = await loadPreview(id!);
      if (!preview) hide(client, id!);
      return preview ? settledMetadata(client, preview) : preview;
    },
    enabled: isPreviewId(id),
    staleTime: 30_000,
    refetchInterval: options.refetchInterval,
  });
}

export type PreviewProxyState = {
  available: boolean;
  reason?: string;
};

/**
 * Wakes the preview and returns where its frame lives. Only explicit
 * actions (mount, Retry, Reload) and recovery from an offline runner
 * refetch it, so a loaded frame never reloads behind the user's back.
 */
export function usePreviewSession(id: string) {
  const client = useQueryClient();
  return useQuery({
    queryKey: previewSessionQueryKey(id),
    queryFn: async ({ signal }) => {
      const session = await api<PreviewSessionResponse>(
        `/api/v1/previews/${encodeURIComponent(id)}/session`,
        { method: "POST", signal }
      );
      const preview = settledMetadata(client, session.preview);
      // Closed while this wake was in flight: the answer is stale.
      if (preview.status === "closed") {
        client.setQueryData(previewQueryKey(id), preview);
        return { status: "closed", preview } satisfies PreviewSessionResponse;
      }
      client.setQueryData(previewQueryKey(id), preview);
      if (session.status === "ready")
        client.setQueryData<PreviewProxyState>(PREVIEW_PROXY_QUERY_KEY, {
          available: true,
        });
      else if (session.status === "proxy_unavailable")
        client.setQueryData<PreviewProxyState>(PREVIEW_PROXY_QUERY_KEY, {
          available: false,
          reason: session.reason,
        });
      // When testing Dispatch inside another Dispatch, the outer proxy
      // strips the cookie needed by an inner proxy. A dev stack can opt
      // one managed preview into its own bundled sample. Never load a
      // runner-supplied URL or path on the controller origin.
      if (
        import.meta.env.DEV &&
        id === import.meta.env.VITE_DISPATCH_STREAM_MOTION_PREVIEW_ID &&
        session.status === "ready" &&
        preview.id === id &&
        preview.path === "/stream-motion.html"
      ) {
        return {
          ...session,
          frameUrl: new URL("/stream-motion.html", location.origin).href,
          frameOrigin: location.origin,
        };
      }
      return session;
    },
    enabled: isPreviewId(id),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** Whether `openUrl` would only reach the same unavailable proxy. */
export function usePreviewProxyUnavailable(): boolean {
  const { data } = useQuery<PreviewProxyState | null>({
    queryKey: PREVIEW_PROXY_QUERY_KEY,
    queryFn: () => null,
    enabled: false,
    staleTime: Infinity,
  });
  return data?.available === false;
}

function closedMetadata(preview: PreviewMetadata): PreviewMetadata {
  return preview.status === "closed"
    ? preview
    : {
        ...preview,
        status: "closed",
        closedAt: preview.closedAt ?? new Date().toISOString(),
      };
}

export function applyPreviewUpdated(
  client: QueryClient,
  incoming: PreviewMetadata
): void {
  // An update that lost a race with the close never reopens the preview.
  const preview = settledMetadata(client, incoming);
  client.setQueryData(previewQueryKey(preview.id), preview);
  client.setQueryData<PreviewSessionResponse>(
    previewSessionQueryKey(preview.id),
    (old) =>
      !old
        ? old
        : preview.status === "closed"
          ? { status: "closed", preview }
          : { ...old, preview }
  );
  invalidateAfterInFlight(client, ["agent-preview", preview.agentId]);
}

export function applyPreviewClosed(
  client: QueryClient,
  previewId: string,
  agentId: string
): void {
  markClosed(client, previewId);
  const known = client.getQueryData<PreviewMetadata | null>(
    previewQueryKey(previewId)
  );
  // In-flight reads and wakes settle through `settledMetadata`, which now
  // reports this id closed whatever they read before the close.
  if (known)
    client.setQueryData(previewQueryKey(previewId), closedMetadata(known));
  else invalidateAfterInFlight(client, previewQueryKey(previewId));
  client.setQueryData<PreviewSessionResponse>(
    previewSessionQueryKey(previewId),
    (old) =>
      old
        ? { status: "closed", preview: closedMetadata(old.preview) }
        : known
          ? { status: "closed", preview: closedMetadata(known) }
          : old
  );
  invalidateAfterInFlight(client, ["agent-preview", agentId]);
}

export function applyPreviewEvent(
  client: QueryClient,
  event: PreviewUiEvent
): void {
  if (event.type === "preview.updated")
    applyPreviewUpdated(client, event.preview);
  else applyPreviewClosed(client, event.previewId, event.agentId);
}

const RECOVERABLE: ReadonlySet<string> = new Set([
  "runner_offline",
  "runner_upgrade_required",
]);

/**
 * After a reconnect or a runner change: re-read metadata, and wake again
 * any pane waiting on its runner. A ready frame is left alone.
 */
export function refreshPreviews(client: QueryClient): void {
  void client.invalidateQueries({ queryKey: PREVIEW_QUERY_PREFIX });
  void client.invalidateQueries({
    queryKey: PREVIEW_SESSION_QUERY_PREFIX,
    predicate: (query) => {
      const data = query.state.data as PreviewSessionResponse | undefined;
      return !!data && RECOVERABLE.has(data.status);
    },
  });
}

// A pop-out window has no event stream of its own; the dashboard relays
// preview lifecycle events to it.
const CHANNEL = "dispatch:previews";

const REFRESH = { type: "previews.refresh" } as const;

/** Tell pop-outs to run `refreshPreviews` too: they have no event stream. */
export function broadcastPreviewRefresh(): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(REFRESH);
    channel.close();
  } catch {
    // Best effort; the window also polls.
  }
}

export function broadcastPreviewEvent(event: PreviewUiEvent): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(event);
    channel.close();
  } catch {
    // Relaying is best effort; the window also polls.
  }
}

function isPreviewEvent(value: unknown): value is PreviewUiEvent {
  const event = value as Partial<PreviewUiEvent> | null;
  if (event?.type === "preview.updated")
    return isPreviewId((event as { preview?: { id?: unknown } }).preview?.id);
  if (event?.type === "preview.closed")
    return (
      isPreviewId((event as { previewId?: unknown }).previewId) &&
      typeof (event as { agentId?: unknown }).agentId === "string"
    );
  return false;
}

export function usePreviewEventRelay(): void {
  const client = useQueryClient();
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = ({ data }) => {
      if (isPreviewEvent(data)) applyPreviewEvent(client, data);
      else if ((data as { type?: unknown } | null)?.type === REFRESH.type)
        refreshPreviews(client);
    };
    return () => channel.close();
  }, [client]);
}

/** Closed or gone ids still in the query cache (data set directly too). */
function cachedClosed(client: QueryClient): string[] {
  const ids: string[] = [];
  for (const query of client
    .getQueryCache()
    .findAll({ queryKey: PREVIEW_QUERY_PREFIX })) {
    if (query.state.status !== "success") continue;
    const data = query.state.data as PreviewMetadata | null;
    if (data === null || data.status === "closed")
      ids.push(String(query.queryKey[1]));
  }
  return ids;
}

/**
 * Preview ids this tab knows are closed or gone. The terminal store keeps
 * them after their queries are garbage-collected, so a closed card never
 * comes back once nothing renders it.
 */
export function useClosedPreviewIds(): ReadonlySet<string> {
  const client = useQueryClient();
  const state = terminal(client);
  const signature = useSyncExternalStore(
    (onChange) => {
      state.listeners.add(onChange);
      const unsubscribe = client.getQueryCache().subscribe((event) => {
        // Only a preview query's settled data can add an id. Other events
        // ("added", observer changes) fire while a card mounts its own query
        // mid-render, and updating this hook's owner then is a render-phase
        // update of another component.
        if (
          event.type === "updated" &&
          event.query.queryKey[0] === PREVIEW_QUERY_PREFIX[0]
        )
          onChange();
      });
      return () => {
        state.listeners.delete(onChange);
        unsubscribe();
      };
    },
    () =>
      [...new Set([...state.hidden, ...cachedClosed(client)])].sort().join(",")
  );
  return useMemo(
    () => new Set(signature ? signature.split(",") : []),
    [signature]
  );
}
