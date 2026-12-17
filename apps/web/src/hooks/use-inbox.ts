/**
 * The Inbox: requests, agent progress and results, derived from the
 * feed the Chat tab already holds. Reviews also have an independent paged
 * read so advancing chat history cannot hide them.
 */
import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { StreamFeedResponse } from "@dispatch/shared";
import { useCallback } from "react";
import type { Block, StreamEntry } from "@dispatch/shared";
import {
  INBOX_CHECKLISTS_MAX,
  INBOX_RESOURCE_POSTS_MAX,
  INBOX_RESOURCES_MAX,
  isInboxResource,
  resourceKey,
  resourcesOf,
  isInboxChecklist,
  reviewFindings,
  reviewStatus,
} from "@dispatch/shared";

import { useClosedPreviewIds } from "@/hooks/use-previews";
import { useStreamFeedSelect } from "@/hooks/use-stream";

const NO_PREVIEWS: ReadonlySet<string> = new Set();

/** A question or form the user has not answered yet. */
export type InboxInput = Extract<
  Block,
  { kind: "question" | "form" | "secret" }
>;

/** A link the stream produced, newest first. */
export type InboxLink = {
  url: string;
  title?: string;
  /** A pull request link, from a `pr` attachment or a PR-shaped URL. */
  pr: boolean;
  kind: "pr" | "preview";
  /** Managed previews: the identity links are deduplicated by. */
  previewId?: string;
  previewAgentId?: string;
  /** The block it came from, for a key and a way back to the feed. */
  blockId: string;
  at: string;
};

/** A review in the stream, newest first. */
export type InboxReview = Extract<Block, { kind: "review" }>;

export type InboxChecklist = Extract<Block, { kind: "tasks" }>;

export type Inbox = {
  rootId: string | null;
  /** Open inputs, oldest first: the order they were asked in. */
  inputs: InboxInput[];
  links: InboxLink[];
  /** Reviews the stream holds, newest first, open ones before settled ones. */
  reviews: InboxReview[];
  /** Recent agent progress, including completed lists; newest first. */
  checklists: InboxChecklist[];
  agentNames: Record<string, string>;
  isLoading: boolean;
  /** The stream behind it failed to load, so it is not known to be empty. */
  error?: Error | null;
  retry?: () => void;
  hasOlderReviews?: boolean;
  loadingOlderReviews?: boolean;
  loadOlderReviews?: () => void;
  /** Reviews that failed to load or refresh, including older pages. */
  reviewsError?: Error | null;
  retryReviews?: () => void;
  retryingReviews?: boolean;
};

export const INBOX_REVIEWS_QUERY_PREFIX = ["inbox-reviews"] as const;
export const inboxReviewsQueryKey = (rootId: string | null) =>
  [...INBOX_REVIEWS_QUERY_PREFIX, rootId] as const;

/** An agent's open question, form or secret request for people. */
export function isOpenInput(block: Block): block is InboxInput {
  if (block.author.kind !== "agent" || block.toAgentId !== null) return false;
  const canceled = (
    block.state as { cancellation?: unknown } | null | undefined
  )?.cancellation;
  if (canceled !== undefined) return false;
  if (block.kind === "question") return block.state?.answer === undefined;
  if (block.kind === "form" || block.kind === "secret")
    return block.state?.submission === undefined;
  return false;
}

/** Derive every authorized input and resource in the selected stream. */
export function deriveInbox(
  entries: readonly StreamEntry[],
  agentId: string | null,
  rootId: string | null,
  openInputs: readonly Block[] = [],
  threadLinks: readonly Block[] = [],
  acrossChecklists: readonly Block[] = [],
  _showChildAgents = true,
  /** Previews this tab knows are closed: they hold no resource slot. */
  closedPreviewIds: ReadonlySet<string> = NO_PREVIEWS
): Pick<Inbox, "inputs" | "links" | "reviews" | "checklists"> {
  const inputs: InboxInput[] = [];
  const links: InboxLink[] = [];
  const reviews: InboxReview[] = [];

  const seen = new Set<string>();
  const asked = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "block") continue;
    const { block } = entry;
    // A review of this agent's work is addressed to it; its own reviews
    // and a person's count too. A review may be on a launch card, which
    // shows it, rather than a row of its own.
    for (const review of [block, ...(block.blocks ?? [])]) {
      if (review.kind !== "review") continue;
      const existing = reviews.findIndex((item) => item.id === review.id);
      if (existing < 0) {
        reviews.push(review);
      } else if (review.updatedAt > reviews[existing]!.updatedAt) {
        reviews[existing] = review;
      }
    }
    if (block.kind === "review") continue;
    if (isOpenInput(block)) {
      inputs.push(block);
      asked.add(block.id);
    }
  }
  // Asks made in a thread (a child asks in its own) are not rows of the
  // feed; the first page lists every open one.
  for (const block of openInputs) {
    if (asked.has(block.id) || !isOpenInput(block)) continue;
    inputs.push(block);
    asked.add(block.id);
  }
  inputs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const settled = (review: InboxReview) =>
    reviewStatus(reviewFindings(review)) === "resolved";
  reviews.sort(
    (a, b) =>
      Number(settled(a)) - Number(settled(b)) ||
      b.createdAt.localeCompare(a.createdAt) ||
      b.id.localeCompare(a.id)
  );

  // Read all copies before filtering: a shown block or old paginated row
  // must not override a more recent supplemental/live version of the same ID.
  const current = new Map<string, Block>();
  const collect = (block: Block) => {
    const previous = current.get(block.id);
    if (!previous || block.updatedAt >= previous.updatedAt)
      current.set(block.id, block);
    for (const shown of block.blocks ?? []) collect(shown);
  };
  for (const entry of entries) collect(entry.block);
  for (const block of acrossChecklists) collect(block);
  for (const block of threadLinks) collect(block);
  const scope = true;
  // Resolve latest copies before filtering, then bound resource posts. Generic
  // batches never consume the resource window; the server also reads direct
  // posts outside the paginated feed into threadLinks (legacy field name).
  // A post whose every resource is a preview this tab knows closed must not
  // take one of the bounded slots from an older open resource.
  const hasShownResource = (block: Block) =>
    resourcesOf(block).some(
      (resource) =>
        !resource.previewId || !closedPreviewIds.has(resource.previewId)
    );
  const recent = [...current.values()]
    .filter(
      (block) =>
        rootId !== null &&
        isInboxResource(block, rootId, scope) &&
        hasShownResource(block)
    )
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)
    )
    .slice(0, INBOX_RESOURCE_POSTS_MAX);
  for (const block of recent) {
    for (const resource of resourcesOf(block)) {
      if (resource.previewId && closedPreviewIds.has(resource.previewId))
        continue;
      const key = resourceKey(resource);
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({
        ...resource,
        ...(resource.kind === "preview" && block.author.kind === "agent"
          ? { previewAgentId: block.author.agentId }
          : {}),
        pr: resource.kind === "pr",
        blockId: block.id,
        at: block.createdAt,
      });
      if (links.length >= INBOX_RESOURCES_MAX) break;
    }
    if (links.length >= INBOX_RESOURCES_MAX) break;
  }
  const checklists = [...current.values()]
    .filter(
      (block): block is InboxChecklist =>
        rootId !== null && isInboxChecklist(block, rootId, scope)
    )
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)
    )
    .slice(0, INBOX_CHECKLISTS_MAX);
  return { inputs, links, reviews, checklists };
}

const EMPTY: Pick<
  Inbox,
  "inputs" | "links" | "reviews" | "checklists" | "agentNames"
> = {
  inputs: [],
  links: [],
  reviews: [],
  checklists: [],
  agentNames: {},
};

/** The Inbox for one agent's page, live off the stream feed cache. */
export function useInbox(agentId: string | null): Inbox {
  const rootId = agentId;
  const reviewFeed = useInfiniteQuery({
    queryKey: inboxReviewsQueryKey(rootId),
    enabled: rootId !== null,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api<StreamFeedResponse>(
        `/api/v1/streams/${rootId}/blocks?reviewsOnly=1&limit=25${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  // Cards read live preview status; a closed one gives up its slot.
  const closedPreviewIds = useClosedPreviewIds();
  // Selected, not read whole: the page that holds the Inbox re-renders only
  // when the Inbox changes, not on every step of every turn in the stream.
  const select = useCallback(
    (
      entries: StreamEntry[],
      across: {
        openInputs: readonly Block[];
        threadLinks: readonly Block[];
        checklists: readonly Block[];
        agentNames: Record<string, string>;
      }
    ) => ({
      ...deriveInbox(
        entries,
        agentId,
        rootId,
        across.openInputs,
        across.threadLinks,
        across.checklists,
        true,
        closedPreviewIds
      ),
      agentNames: across.agentNames,
    }),
    [agentId, rootId, closedPreviewIds]
  );
  const feed = useStreamFeedSelect(rootId, select, false);
  const derived = rootId === null ? EMPTY : (feed.data ?? EMPTY);
  return {
    rootId,
    inputs: derived.inputs,
    links: derived.links,
    reviews: reviewFeed.data
      ? deriveInbox(
          reviewFeed.data.pages.flatMap((page) => page.entries),
          agentId,
          rootId
        ).reviews
      : derived.reviews,
    hasOlderReviews: reviewFeed.hasNextPage,
    loadingOlderReviews: reviewFeed.isFetchingNextPage,
    loadOlderReviews: () => {
      void reviewFeed.fetchNextPage();
    },
    reviewsError: reviewFeed.error,
    retryReviews: () => {
      void (reviewFeed.isFetchNextPageError
        ? reviewFeed.fetchNextPage()
        : reviewFeed.refetch());
    },
    retryingReviews: reviewFeed.isFetching,
    checklists: derived.checklists,
    agentNames: Object.assign(
      {},
      ...(reviewFeed.data?.pages.map((page) => page.agentNames) ?? []),
      derived.agentNames
    ),
    isLoading: rootId !== null && feed.isLoading,
    error: feed.data ? null : feed.error,
    retry: () => {
      void feed.refetch();
    },
  };
}
