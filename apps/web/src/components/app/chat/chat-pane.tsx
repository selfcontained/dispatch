import { isUserInputBlock, isFailedParentInput } from "@dispatch/shared";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  BlockOption,
  StreamBlockEntry,
  StreamEntry,
} from "@dispatch/shared";
import { AnimatePresence, motion, MotionConfig } from "framer-motion";
import {
  chatShowBackgroundTurnsAtom,
  chatShowLastMessageAtom,
} from "@/lib/store";
import { getDefaultStore, useAtomValue } from "jotai";
import { useSearchParams } from "react-router-dom";
import { ArrowDown, MessageSquare } from "lucide-react";

import { type ChatUserAttachmentInput } from "@/components/app/chat/chat-attachments";
import { RequestContext } from "./request-context";
import { PermissionRequests } from "./permission-requests";
import {
  ComposerMeta,
  type ComposerUsageControl,
} from "@/components/app/chat/composer-meta";
import { ComposerModelControl } from "@/components/app/chat/composer-agent-controls";
import { StopTurnButton } from "@/components/app/chat/stop-turn-button";
import { ChatComposer } from "@/components/app/chat/chat-composer";
import type { BlockStatePatch } from "@/components/app/chat/block-bodies";
import {
  arrivedEntryIds,
  ChatFeed,
  type FeedPlace,
  latestAgentBlockId,
  entryGrowthKey,
} from "@/components/app/chat/chat-feed";
import {
  composerDisabledReason,
  composerWaitReason,
} from "@/components/app/chat/composer-disabled";
import { turnAnswerText } from "@/components/app/chat/turn/answer-text";
import { ComposerActivity } from "./turn/composer-activity";
import {
  isComposerPlaceholder,
  usePlaceholderId,
  useLiveComposerId,
} from "./turn/composer-activity-context";
import { BackgroundActivity } from "./turn/background-activity";
import {
  backgroundLabel,
  isQuietSend,
  visibleFeedEntries,
} from "@/components/app/chat/turn/visible-feed";
import { TasksStrip } from "@/components/app/chat/turn/tasks-strip";
import {
  agentDisplayName,
  mentionablesOf,
} from "@/components/app/chat/chat-entries";
import {
  latestTurnPlan,
  newestTurnEntry,
} from "@/components/app/chat/turn/turn-feed";
import { useChatFeedContext } from "@/components/app/chat/use-chat-feed-context";
import { type Agent } from "@/components/app/types";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { IconButton } from "@/components/ui/icon-button";
import { useDescendantAgentIds } from "@/hooks/use-agent-tree";
import { AgentMcpDialog, type McpInventoryControl } from "./agent-mcp-dialog";
import { useAgentCommands } from "@/hooks/use-agent-commands";
import {
  useAnswerQuestion,
  useMarkStreamRead,
  usePostBlock,
  useRetryDelivery,
  useRetryTurn,
  useResendAfterSignIn,
  useSetBlockState,
  useStreamFeed,
  useSubmitForm,
  useToggleReaction,
} from "@/hooks/use-stream";
import {
  findEntryNode,
  useBlockJump,
  useJumpToTurn,
} from "@/hooks/use-block-jump";
import { useDrawerRoute } from "@/hooks/use-drawer-route";
import { BLOCK_PARAM } from "@/lib/agent-routes";
import { windowingSupported } from "@/components/app/chat/windowed-rows";
import { uploadAgentFile } from "@/lib/file-upload";
import {
  type ChatScrollAnchor,
  type ChatScrollPosition,
  chatScrollPositionAtomFamily,
} from "@/lib/store";
import { cn } from "@/lib/utils";

export type ChatPaneProps = {
  agentId: string | null;
  agent: Agent | null;
  agents?: Agent[];
  /**
   * The pane is on screen: its tab is active (or it sits in a split). While false the
   * pane stays mounted — feed, scroll position and draft intact — but does
   * not mark anything read or take focus.
   */
  active: boolean;
  /** Show the turns and posts of the agents under this one (default on). */
  openLightbox: (
    fileId: number,
    order?: number[],
    selection?: { captions: string[]; index: number }
  ) => void;
  /** Opens the Changes tab on a file (a review finding's path). */
  onOpenPath?: (path: string, line: number | null) => void;
  isMobile: boolean;
  /** A docked preview leaves too little feed for the pinned request. */
  compact?: boolean;
};

/** Agent identity is separate from the stored stream location. */
export type StreamView = {
  /** The agent whose page this is. */
  agentId: string;
  /** The stream containing these rows (legacy containers may differ). */
  rootId: string;
  /** Every agent under `agentId`. */
  descendants: ReadonlySet<string>;
};

/**
 * Whose a feed row is, from the page's point of view: the page agent's own
 * (its turns, its posts, posts addressed to it, and on the root's page the
 * stream's own marks), a descendant's (a child's turn, a child's post, a
 * launch addressed to a child), or another agent's altogether.
 */
export function entryOwner(
  entry: StreamEntry,
  view: StreamView
): "own" | "child" | "other" {
  const { agentId, rootId, descendants } = view;
  const isRoot = agentId === rootId;
  const { author, toAgentId } = entry.block;
  // A child's launch card is the one entry for it in its parent's stream,
  // and the parent's record of starting it: it stays in the parent's view
  // whether or not child activity is shown. The child's work is inside it.
  if (
    entry.block.kind === "launch" &&
    toAgentId !== null &&
    toAgentId !== agentId &&
    descendants.has(toAgentId)
  ) {
    return "own";
  }
  if (author.kind === "agent") {
    if (author.agentId === agentId) return "own";
    if (descendants.has(author.agentId)) return "child";
  }
  if (toAgentId === agentId) return "own";
  if (toAgentId !== null && descendants.has(toAgentId)) return "child";
  return isRoot ? "own" : "other";
}

/** Stored rows are visible regardless of author or the retired preference. */
export function filterStreamView(
  entries: readonly StreamEntry[],
  _view: StreamView,
  _showChildAgents: boolean
): StreamEntry[] {
  return [...entries];
}

/**
 * What the main column shows of the feed. A reply (a block under a thread,
 * a turn's answer to a thread reply included) lives in the drawer's thread
 * page only, except user-directed asks and an agent's post to another
 * agent. The page agent's own sends stay out of its column unless
 * background turns are shown (see `visibleFeedEntries`).
 */
export function visibleStreamEntries(
  entries: StreamEntry[],
  view: StreamView | null,
  showChildAgents: boolean,
  reveal?: string | true | null,
  keep?: ReadonlySet<string>
): StreamEntry[] {
  const filtered = (
    view ? filterStreamView(entries, view, showChildAgents) : entries
  ).filter((entry) => {
    // Direct child pages show their own launch-thread conversation even
    // when the root stream's child-activity toggle is off.
    if (
      entry.launchThread &&
      view &&
      view.agentId !== view.rootId &&
      entryOwner(entry, view) === "own"
    )
      return true;
    if (showChildAgents && entry.launchThread) return true;
    return isMainColumnEntry(entry);
  });
  // Reviews stay attached to their launch when that launch is on this page.
  // A review whose launch is on an older page remains independently visible.
  const attachedReviews = new Set(
    filtered.flatMap((entry) =>
      entry.block.kind === "launch"
        ? (entry.block.blocks ?? [])
            .filter((block) => block.kind === "review")
            .map((block) => block.id)
        : []
    )
  );
  return visibleFeedEntries(
    filtered.filter((entry) => !attachedReviews.has(entry.id)),
    view?.agentId,
    reveal,
    keep
  );
}

export function isMainColumnEntry(entry: StreamEntry): boolean {
  const { block } = entry;
  if (
    block.threadId === null ||
    isUserInputBlock(block) ||
    isFailedParentInput(block) ||
    block.kind === "review"
  )
    return true;
  return block.author.kind === "agent" && block.toAgentId !== null;
}

/** How many older pages a reload looks through for the row it left on. */
const RESTORE_SEEK_PAGES = 20;

/**
 * The live narrow-screen repro caught a 4px clamp after a row shrank and
 * regrew in one frame. 100px leaves room for that transient while a reader
 * beyond the buffer stays put, before the 160px jump button appears.
 * Larger observed shrinks (240–480px) adopt their shorter bottom first.
 */
const TAIL_BUFFER_PX = 100;
/** Scrolled up past this much of the view, the jump-to-bottom button shows. */
const JUMP_BUTTON_PX = 160;
/** Quiet this long, the jump button's smooth scroll has settled. */
const JUMP_SETTLE_MS = 150;
/** A smooth scroll still under way after this long is finished by a jump. */
const JUMP_MAX_MS = 1500;
/** The reader's own input on the scroller ends a jump where it is. */
const JUMP_INTERRUPTS = [
  "wheel",
  "touchstart",
  "pointerdown",
  "keydown",
] as const;

/**
 * Where a reader was in one agent's feed.
 *
 * ChatPane is keyed by agent id (see AgentPane), so switching agents
 * unmounts it and its scroll position goes with it: the feed always
 * reopened pinned to the newest message, and anyone reading back through
 * history had to walk down to their place again. This remembers the row
 * they were parked on instead, per agent, in local storage, so a reload
 * lands there too.
 *
 * Read once at mount and written from a throttled scroll handler, through
 * the store rather than a hook: nothing needs to re-render when it changes.
 */
export type { ChatScrollAnchor, ChatScrollPosition };

/** Bounded so a long history of agent hopping can't grow storage without end. */
const SCROLL_MEMORY_LIMIT = 50;
/** The agents with a remembered position, least recently read or written first. */
const SCROLL_MEMORY_INDEX_KEY = "dispatch:chat-scroll-index";

function scrollMemoryKey(agentId: string): string {
  return `dispatch:chat-scroll:${agentId}`;
}

function readScrollIndex(): string[] {
  try {
    const raw = window.localStorage.getItem(SCROLL_MEMORY_INDEX_KEY);
    const value: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(value)
      ? value.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

/** The agent this tab last marked most recent: scrolling it needs no new mark. */
let lastTouchedAgent: string | null = null;

/** Mark `agentId` most recent, and forget whoever falls off the end. */
function touchScrollIndex(agentId: string): void {
  if (lastTouchedAgent === agentId) return;
  lastTouchedAgent = agentId;
  const index = readScrollIndex().filter((id) => id !== agentId);
  index.push(agentId);
  for (const dropped of index.splice(
    0,
    Math.max(0, index.length - SCROLL_MEMORY_LIMIT)
  )) {
    forgetScrollPosition(dropped);
  }
  try {
    window.localStorage.setItem(SCROLL_MEMORY_INDEX_KEY, JSON.stringify(index));
  } catch {
    // Storage unavailable: positions live for this tab only.
  }
}

function forgetScrollPosition(agentId: string): void {
  chatScrollPositionAtomFamily.remove(agentId);
  try {
    window.localStorage.removeItem(scrollMemoryKey(agentId));
  } catch {
    // Storage unavailable: nothing was kept there either.
  }
}

export function rememberChatScrollPosition(
  agentId: string,
  position: ChatScrollPosition
): void {
  touchScrollIndex(agentId);
  getDefaultStore().set(chatScrollPositionAtomFamily(agentId), position);
}

export function readChatScrollPosition(
  agentId: string | null
): ChatScrollPosition | null {
  if (!agentId) return null;
  return getDefaultStore().get(chatScrollPositionAtomFamily(agentId));
}

/** Tests share the module with each other; let them start clean. */
export function clearChatScrollMemory(): void {
  lastTouchedAgent = null;
  for (const agentId of readScrollIndex()) forgetScrollPosition(agentId);
  try {
    window.localStorage.removeItem(SCROLL_MEMORY_INDEX_KEY);
  } catch {
    // Storage unavailable.
  }
}

/**
 * The page agent's turn whose message just landed: settled, with text,
 * not noticed before. Every settled turn present at the first pass is
 * remembered without being reported, so history never counts as landing.
 * Hidden history still initializes bookkeeping; only visible answers can land.
 */
export function landedTurn(
  entries: readonly StreamEntry[],
  agentId: string,
  seen: Set<string>,
  visibleEntries: readonly StreamEntry[] = entries
): StreamBlockEntry | null {
  const first = seen.size === 0;
  const visibleIds = new Set(visibleEntries.map((entry) => entry.id));
  let landed: StreamBlockEntry | null = null;
  for (const entry of entries) {
    const turn = entry.block.turn;
    if (!turn?.settled) continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const by =
      entry.block.author.kind === "agent" ? entry.block.author.agentId : null;
    if (
      first ||
      by !== agentId ||
      !visibleIds.has(entry.id) ||
      !turnAnswerText(entry.block, turn).trim()
    )
      continue;
    landed = entry;
  }
  return landed;
}

/** Room left above the reply's header when the reader is put at its start. */
const REPLY_START_GAP_PX = 8;

/** Scroll so the reply's header sits at the top of the view, as far as the content allows. */
export function alignReplyStart(el: HTMLElement, turnId: string): void {
  const post = el.querySelector<HTMLElement>(
    `[data-testid="chat-message"][data-block-id="${turnId}"]`
  );
  if (!post) return;
  const postTop =
    post.getBoundingClientRect().top -
    el.getBoundingClientRect().top +
    el.scrollTop;
  el.scrollTop = Math.max(0, postTop - REPLY_START_GAP_PX);
}

/**
 * Where to scroll so a reply that would not fit under the fold starts at
 * the top of the view, or null when pinning the bottom keeps its start in
 * sight. The reply's body may still be easing open, so its final height is
 * read from the content inside the wrapper, not the wrapper.
 */
export function replyStartIfTall(
  el: HTMLElement,
  turnId: string
): number | null {
  const post = el.querySelector<HTMLElement>(
    `[data-testid="chat-message"][data-block-id="${turnId}"]`
  );
  if (!post) return null;
  const body = post.querySelector<HTMLElement>(
    '[data-testid="chat-turn-body"]'
  );
  const inner = body?.firstElementChild;
  const postRect = post.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  const finalPostHeight =
    body && inner
      ? postRect.height -
        body.getBoundingClientRect().height +
        inner.getBoundingClientRect().height
      : postRect.height;
  const postTop = postRect.top - elRect.top + el.scrollTop;
  const finalScrollHeight = el.scrollHeight - postRect.height + finalPostHeight;
  const bottomPinnedTop = finalScrollHeight - el.clientHeight;
  if (postTop - REPLY_START_GAP_PX >= bottomPinnedTop) return null;
  return Math.max(0, postTop - REPLY_START_GAP_PX);
}

function entryNodes(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>("[data-chat-entry-id]")];
}

/** How many rows down from the fold are kept as fallback anchors. */
const ANCHOR_COUNT = 8;

/**
 * The rows on screen, starting with the first one not entirely above the
 * fold — what the reader is looking at — each with its top edge relative to
 * the top of the viewport. Measured from rects so it does not depend on the
 * offset parent.
 */
function visibleAnchors(el: HTMLElement): ChatScrollAnchor[] {
  const top = el.getBoundingClientRect().top;
  const anchors: ChatScrollAnchor[] = [];
  for (const node of entryNodes(el)) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom <= top) continue;
    const entryId = node.dataset.chatEntryId;
    if (entryId) anchors.push({ entryId, offset: rect.top - top });
    if (anchors.length === ANCHOR_COUNT) break;
  }
  return anchors;
}

/**
 * Puts the feed back against the first anchor that is still here. False
 * when none of them are — the reader's whole neighbourhood has gone.
 */
function scrollToAnchor(el: HTMLElement, anchors: ChatScrollAnchor[]): boolean {
  const nodes = entryNodes(el);
  for (const anchor of anchors) {
    const node = nodes.find((n) => n.dataset.chatEntryId === anchor.entryId);
    if (!node) continue;
    const delta =
      node.getBoundingClientRect().top -
      el.getBoundingClientRect().top -
      anchor.offset;
    // Sub-pixel slack: re-applying a place already held must not scroll.
    if (Math.abs(delta) >= 1) el.scrollTop += delta;
    return true;
  }
  return false;
}

/**
 * How often the position is recorded while the feed is moving. Cheap
 * enough to be this frequent — the scan above measures 0.05ms on a 75-row
 * feed — and it bounds how much of a fling a switch mid-gesture can lose.
 */
export const REMEMBER_THROTTLE_MS = 50;

/** How long the feed must sit still before the final, exact record. */
export const REMEMBER_SETTLE_MS = 150;

const DISPATCH_SLASH_COMMANDS = [
  {
    name: "mcp",
    description: "Show MCP servers and tools",
    source: "dispatch" as const,
  },
  {
    name: "usage",
    description: "Show usage and plan limits",
    source: "dispatch" as const,
  },
] as const;

const DISPATCH_SLASH_COMMAND_NAMES = new Set<string>(
  DISPATCH_SLASH_COMMANDS.map((command) => command.name)
);

export function ChatPane({
  agentId,
  agent,
  agents = [],
  active,
  openLightbox,
  onOpenPath,
  isMobile,
  compact,
}: ChatPaneProps): JSX.Element {
  // Every selected agent owns a home stream, independent of lineage.
  const rootId = agentId;
  const quiet = false;
  const showLastMessage = useAtomValue(chatShowLastMessageAtom);
  const agentCommands = useAgentCommands(agentId, active);
  const mcpInventory = useRef<McpInventoryControl>(null);
  const usagePopover = useRef<ComposerUsageControl>(null);
  const slashCommands = [
    ...DISPATCH_SLASH_COMMANDS,
    ...agentCommands.filter(
      (command) => !DISPATCH_SLASH_COMMAND_NAMES.has(command.name.toLowerCase())
    ),
  ];
  const onDispatchCommand = useCallback((name: string) => {
    if (name === "mcp") {
      mcpInventory.current?.open();
      return true;
    }
    if (name === "usage") {
      usagePopover.current?.open();
      return true;
    }
    return false;
  }, []);
  const descendants = useDescendantAgentIds(agentId);
  const feed = useStreamFeed(rootId, false);
  const send = usePostBlock(rootId);
  const answer = useAnswerQuestion(rootId);
  const submitForm = useSubmitForm(rootId);
  const setBlockState = useSetBlockState(rootId);
  const retry = useRetryDelivery(rootId);
  const retryTurn = useRetryTurn(rootId);
  const resendAfterSignIn = useResendAfterSignIn(rootId);
  const reaction = useToggleReaction(rootId);
  const markRead = useMarkStreamRead(rootId, feed.unreadCount);
  const postTo = undefined;

  // The open thread lives in the URL and shows in the right drawer; the
  // pane only needs to know one is open (the composer yields focus) and
  // how to open one.
  const { threadId: openThreadId, openThread: onOpenThread } = useDrawerRoute();

  const entries = feed.entries;
  const view = useMemo<StreamView | null>(
    () => (agentId && rootId ? { agentId, rootId, descendants } : null),
    [agentId, descendants, rootId]
  );
  const [searchParams, setSearchParams] = useSearchParams();
  const jumpToRequest = useJumpToTurn();
  const jumpBlockId = searchParams.get(BLOCK_PARAM);
  const showBackground = useAtomValue(chatShowBackgroundTurnsAtom);
  const reveal = showBackground || jumpBlockId;
  const inspecting =
    !showBackground && jumpBlockId
      ? entries.find(
          (entry) => entry.id === jumpBlockId && backgroundLabel(entry)
        )
      : undefined;
  // Sends retried in this pane keep their row while the receipt settles.
  const [retried, setRetried] = useState<ReadonlySet<string>>(() => new Set());
  const composerId = useLiveComposerId();
  const placeholderId = usePlaceholderId();
  const visibleEntries = useMemo(() => {
    const visible = visibleStreamEntries(entries, view, true, reveal, retried);
    return placeholderId
      ? visible.filter(
          ({ block }) => !isComposerPlaceholder(block, placeholderId)
        )
      : visible;
  }, [entries, view, reveal, retried, placeholderId]);
  // The page agent's own rows: what its composer answers, what its Stop
  // button stops, whose plan sits above the composer.
  const ownEntries = useMemo(
    () =>
      view
        ? entries.filter((entry) => entryOwner(entry, view) === "own")
        : entries,
    [entries, view]
  );

  // ---- scroll: follow the bottom unless the user scrolled up ---------------
  const scrollRef = useRef<HTMLDivElement>(null);
  const savedPositionRef = useRef(readChatScrollPosition(agentId));
  const [following, setFollowing] = useState(
    () => savedPositionRef.current?.following ?? true
  );
  const updateFollowing = useCallback((value: boolean) => {
    setFollowing(value);
  }, []);
  const [pendingBelow, setPendingBelow] = useState(false);
  /** Scrolled up far enough that a way back to the bottom is worth showing. */
  const [farFromBottom, setFarFromBottom] = useState(false);
  const lastEntryIdRef = useRef<string | null>(null);
  /** Id plus version of the tail entry: a streaming row grows in place. */
  const lastEntryKeyRef = useRef<string | null>(null);
  const seenEntryIdsRef = useRef<ReadonlySet<string>>(new Set());
  /** Turns whose message has already landed, so a settle is noticed once. */
  const settledTurnIdsRef = useRef<Set<string>>(new Set());
  /**
   * Turns whose answer was on screen while it streamed. A reader who
   * followed one down has already read its start; its settling must not
   * send them back up to it.
   */
  const streamedTurnIdsRef = useRef<Set<string>>(new Set());
  /**
   * When the reader was last put at the start of a tall reply, or 0. The
   * content observer must not drag them back to the bottom while that
   * reply's body is still easing open, and the scroll handler must not
   * re-arm following off the jump itself: at that instant the body is
   * still short, so the reply's start reads as "near the bottom". Reaching
   * the bottom later, once the settle has played out, clears it.
   */
  const anchoredRef = useRef(0);
  /** The turn whose reply start the reader is held at, while anchored. */
  const anchorTurnRef = useRef<string | null>(null);
  const ANCHOR_HOLD_MS = 1200;
  const olderLoadRef = useRef<{ height: number; top: number } | null>(null);
  const restoredRef = useRef(false);
  /** The windowed feed's own hold on the reader's place (see ChatFeed). */
  const placeRef = useRef<FeedPlace | null>(null);
  const rememberTimerRef = useRef<number | null>(null);
  const rememberedAtRef = useRef(0);
  // Measure against the bottom before content changes. A browser clamp
  // during shrink/regrowth must not turn new content into a reader scroll.
  const knownHeightRef = useRef(0);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "auto") => {
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTo({ top: el.scrollHeight, behavior });
      if (behavior === "auto") {
        knownHeightRef.current = el.scrollHeight;
        updateFollowing(true);
        setPendingBelow(false);
      }
    },
    [updateFollowing]
  );

  // Give the browser the destination so the compositor can keep scrolling
  // while React handles the delivery and turn-start events on the main thread.
  const tailTarget = useRef<number | null>(null);
  const cancelTail = useCallback(() => {
    if (tailTarget.current === null) return;
    tailTarget.current = null;
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollTop, behavior: "instant" });
  }, []);
  const followBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (
      !restoredRef.current ||
      !window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches
    ) {
      scrollToBottom();
      return;
    }
    const bottom = el.scrollHeight - el.clientHeight;
    if (bottom - el.scrollTop <= 1) {
      tailTarget.current = null;
      return;
    }
    if (
      tailTarget.current !== null &&
      Math.abs(bottom - tailTarget.current) < 32 &&
      Math.abs(el.scrollTop - tailTarget.current) > 1
    )
      return;
    tailTarget.current = bottom;
    el.scrollTo({ top: bottom, behavior: "smooth" });
  }, [scrollToBottom]);
  useEffect(() => {
    const el = scrollRef.current;
    // The reader taking the wheel also ends the hold at a reply's start:
    // re-aligning as its body settles would pull them back up to it.
    const interrupt = () => {
      cancelTail();
      anchorTurnRef.current = null;
    };
    for (const type of JUMP_INTERRUPTS)
      el?.addEventListener(type, interrupt, { passive: true });
    return () => {
      cancelTail();
      for (const type of JUMP_INTERRUPTS)
        el?.removeEventListener(type, interrupt);
    };
  }, [cancelTail]);

  // While following, the bottom stays in view through every change in the
  // content's height, not only the ones the layout effect below can name: a
  // turn's body easing open over a few frames, a streamed line landing, an
  // image sizing itself. Watch the scroller too: the composer can grow
  // after sending, reducing the space available for the stream.
  const contentRef = useRef<HTMLDivElement>(null);
  const isFollowing = useCallback(() => {
    const el = scrollRef.current;
    // A child layout effect can observe a shrink before our scroll event
    // or observer. Adopt that shorter bottom before windowing holds a row
    // in place; a browser clamp is already at that bottom.
    if (el)
      knownHeightRef.current = Math.min(
        knownHeightRef.current,
        el.scrollHeight
      );
    return Boolean(
      el &&
      anchoredRef.current === 0 &&
      (tailTarget.current !== null ||
        knownHeightRef.current - el.clientHeight - el.scrollTop <=
          TAIL_BUFFER_PX)
    );
  }, []);
  // Windowing also checks after commits that only changed the composer.
  // An idle reader inside the buffer stays put until the content changes;
  // an exact bottom remains pinned through windowing's own measurements.
  const isFollowingContentChange = useCallback(() => {
    if (tailTarget.current !== null) return anchoredRef.current === 0;
    const el = scrollRef.current;
    if (!el) return false;
    const changed = el.scrollHeight !== knownHeightRef.current;
    const atBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
    return isFollowing() && (changed || atBottom);
  }, [isFollowing]);
  useEffect(() => {
    const el = contentRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let previousClientHeight = scrollRef.current?.clientHeight ?? 0;
    const observer = new ResizeObserver(() => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      const contentChanged = scroller.scrollHeight !== knownHeightRef.current;
      // A growing draft changes the viewport, not the stream. Only a reader
      // at the previous viewport's bottom follows that resize; the buffer
      // belongs to content arrivals, not composer-only changes.
      const wasAtBottom =
        knownHeightRef.current - previousClientHeight - scroller.scrollTop <= 2;
      previousClientHeight = scroller.clientHeight;
      if (anchoredRef.current !== 0) {
        // The reader was put at the start of a tall reply whose body is
        // still easing open: the scroller could not reach that start while
        // the content was short, so align again as it grows, then let go.
        if (
          anchorTurnRef.current &&
          Date.now() - anchoredRef.current < ANCHOR_HOLD_MS
        ) {
          const scroller = scrollRef.current;
          if (scroller) alignReplyStart(scroller, anchorTurnRef.current);
        }
        if (scrollRef.current)
          knownHeightRef.current = scrollRef.current.scrollHeight;
        return;
      }
      const tailing =
        tailTarget.current !== null ||
        (contentChanged ? isFollowing() : wasAtBottom);
      updateFollowing(tailing);
      if (tailing) followBottom();
      if (scrollRef.current)
        knownHeightRef.current = scrollRef.current.scrollHeight;
    });
    observer.observe(el);
    if (scrollRef.current) observer.observe(scrollRef.current);
    return () => observer.disconnect();
  }, [isFollowing, followBottom, updateFollowing]);

  // Reading every row's rect is too much to do on each scroll event, so
  // this is throttled rather than called from the handler directly.
  const remember = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !agentId) return;
    rememberedAtRef.current = Date.now();
    const followingTail = isFollowing();
    // Restoring a following pane uses only the bottom, so avoid measuring
    // and persisting individual rows on every few frames of an arrival.
    if (followingTail && readChatScrollPosition(agentId)?.following) return;
    rememberChatScrollPosition(agentId, {
      following: followingTail,
      anchors: followingTail ? [] : visibleAnchors(el),
    });
  }, [agentId, isFollowing]);

  // Throttled, and again once the feed settles. It has to keep recording
  // through a long scroll, not only at its ends: the pane can be unmounted
  // mid-fling, and measuring then is too late — React has detached the feed
  // by the time the cleanup runs and every row measures zero. So the worst
  // a switch-while-still-scrolling can cost is one throttle window of
  // movement, rather than the whole gesture.
  const rememberSoon = useCallback(() => {
    if (Date.now() - rememberedAtRef.current >= REMEMBER_THROTTLE_MS) {
      remember();
    }
    if (rememberTimerRef.current !== null) {
      window.clearTimeout(rememberTimerRef.current);
    }
    rememberTimerRef.current = window.setTimeout(() => {
      rememberTimerRef.current = null;
      remember();
    }, REMEMBER_SETTLE_MS);
  }, [remember]);

  useEffect(
    () => () => {
      if (rememberTimerRef.current !== null) {
        window.clearTimeout(rememberTimerRef.current);
      }
    },
    []
  );

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (tailTarget.current !== null) followBottom();
    // A shrink may clamp the browser before the observer runs. Adopt the
    // shorter bottom now; growth must keep the previous bottom until pinned.
    knownHeightRef.current = Math.min(
      knownHeightRef.current || el.scrollHeight,
      el.scrollHeight
    );
    const distance = knownHeightRef.current - el.scrollTop - el.clientHeight;
    const atBottom = tailTarget.current !== null || distance <= TAIL_BUFFER_PX;
    setFarFromBottom(distance > JUMP_BUTTON_PX);
    if (atBottom && Date.now() - anchoredRef.current < ANCHOR_HOLD_MS) {
      rememberSoon();
      return;
    }
    if (atBottom) anchoredRef.current = 0;
    updateFollowing(atBottom);
    if (atBottom) setPendingBelow(false);
    rememberSoon();
  }, [followBottom, rememberSoon, updateFollowing]);

  const { loadOlder: fetchOlder } = feed;

  /**
   * The jump button's smooth scroll. Rows it passes mount and measure on
   * the way down, and the windowed feed holding the reader's place through
   * that would write scrollTop, which cancels a smooth scroll midway; the
   * bottom it was aimed at also moves as estimates become real heights. So
   * the place is let go for the trip, and once the scroll settles the rest
   * of the way is a jump, which re-arms following. The reader taking the
   * wheel mid-trip keeps where they stop.
   */
  const jumpCleanupRef = useRef<(() => void) | null>(null);
  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    jumpCleanupRef.current?.();
    anchoredRef.current = 0;
    setPendingBelow(false);
    const release = placeRef.current?.suspend();
    let settleTimer = 0;
    const startedAt = Date.now();
    const cleanup = () => {
      window.clearTimeout(settleTimer);
      el.removeEventListener("scroll", onTripScroll);
      for (const type of JUMP_INTERRUPTS) {
        el.removeEventListener(type, cleanup);
      }
      if (jumpCleanupRef.current === cleanup) jumpCleanupRef.current = null;
      release?.();
    };
    const settle = () => {
      // Snap before letting go, so the feed takes its place at the bottom.
      scrollToBottom();
      cleanup();
    };
    const armSettle = () => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(
        settle,
        Date.now() - startedAt >= JUMP_MAX_MS ? 0 : JUMP_SETTLE_MS
      );
    };
    function onTripScroll() {
      armSettle();
    }
    el.addEventListener("scroll", onTripScroll, { passive: true });
    for (const type of JUMP_INTERRUPTS) {
      el.addEventListener(type, cleanup, { passive: true });
    }
    jumpCleanupRef.current = cleanup;
    armSettle();
    scrollToBottom("smooth");
  }, [scrollToBottom]);
  useEffect(() => () => jumpCleanupRef.current?.(), []);
  const loadOlder = useCallback(() => {
    const el = scrollRef.current;
    if (el)
      olderLoadRef.current = { height: el.scrollHeight, top: el.scrollTop };
    placeRef.current?.holdBelow();
    fetchOlder();
  }, [fetchOlder]);

  /** Pages asked for while looking for the row a reader left on. */
  const seekingRef = useRef(false);
  const seekPagesRef = useRef(0);
  const { hasOlder, isFetchingOlder } = feed;
  /**
   * Put the reader back on the row they left on: true when that is done,
   * or still under way (an older page asked for, the row not loaded yet);
   * false when there is nothing to go back to and the feed should open at
   * the newest.
   */
  const seekSaved = useCallback(
    (el: HTMLElement): boolean => {
      const saved = savedPositionRef.current;
      if (saved === null || saved.following) return false;
      if (scrollToAnchor(el, saved.anchors)) {
        seekingRef.current = false;
        restoredRef.current = true;
        placeRef.current?.takeHere();
        return true;
      }
      if (!hasOlder || seekPagesRef.current >= RESTORE_SEEK_PAGES) return false;
      seekingRef.current = true;
      if (!isFetchingOlder) {
        seekPagesRef.current += 1;
        fetchOlder();
      }
      return true;
    },
    [fetchOlder, hasOlder, isFetchingOlder]
  );

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Observe settlement before restoration/pagination early returns. Hidden
    // no-op history establishes the baseline without becoming a scroll target.
    const landed = agentId
      ? landedTurn(entries, agentId, settledTurnIdsRef.current, visibleEntries)
      : null;
    // Older page landed above: keep what the user was reading in place.
    // A windowed feed holds its own place (the rows below the view are
    // spacers whose heights move too, so the height difference is not the
    // page's); only a feed that renders every row is corrected here.
    const anchor = olderLoadRef.current;
    if (anchor && el.scrollHeight > anchor.height) {
      if (!windowingSupported()) {
        el.scrollTop = anchor.top + (el.scrollHeight - anchor.height);
      }
      olderLoadRef.current = null;
      return;
    }
    const last = visibleEntries[visibleEntries.length - 1];
    const lastId = last?.id ?? null;
    // A turn is anchored where it started and never moves, so a link or a
    // review block written mid-turn lands below it and becomes the tail.
    // Reading growth off the tail alone would then stop following the turn
    // itself, which is the thing still getting taller.
    const liveTurn = newestTurnEntry(visibleEntries);
    if (
      liveTurn?.block.turn &&
      !liveTurn.block.turn.settled &&
      turnAnswerText(liveTurn.block, liveTurn.block.turn).trim()
    )
      streamedTurnIdsRef.current.add(liveTurn.id);
    const growth = [
      last ? entryGrowthKey(last) : null,
      liveTurn && !liveTurn.block.turn?.settled
        ? entryGrowthKey(liveTurn)
        : null,
    ].filter((key): key is string => key !== null);
    const lastKey = growth.length > 0 ? growth.join("|") : null;
    // A live row is not always the last one: a block can arrive
    // late and land by time below the newest row. Any unseen row sitting
    // under a seen one is an arrival; only "Load older" adds rows above.
    // Revealing a quiet row (a background turn or an own send) is not news.
    const quiet = (entry: StreamEntry | undefined) =>
      !!entry &&
      (!!backgroundLabel(entry) || (!!agentId && isQuietSend(entry, agentId)));
    const arrivals = visibleEntries.filter((entry) => !quiet(entry));
    const arrived = arrivedEntryIds(seenEntryIdsRef.current, arrivals);
    const newTail =
      lastId !== null && !quiet(last) && !seenEntryIdsRef.current.has(lastId);
    seenEntryIdsRef.current = new Set(visibleEntries.map((e) => e.id));
    // Removing an empty settled tail exposes an existing row; it is not an arrival.
    const appended =
      (lastId !== lastEntryIdRef.current && newTail) || arrived.length > 0;
    // A streaming turn keeps its id while it grows; that is still new
    // content below the fold for a reader who is following.
    const grew = !appended && lastKey !== lastEntryKeyRef.current;
    lastEntryIdRef.current = lastId;
    lastEntryKeyRef.current = lastKey;
    // Take the decision before adopting the new bottom. Other renders
    // must leave the previous height intact until a content change arrives.
    const tailing = isFollowing();
    if (appended || grew) knownHeightRef.current = el.scrollHeight;
    // Seeking the row a reader left on, older than what was loaded: each
    // page that lands is looked through, and the next asked for, until the
    // row turns up or the history runs out.
    if (seekingRef.current) {
      if (seekSaved(el)) return;
      seekingRef.current = false;
      restoredRef.current = true;
      updateFollowing(true);
      scrollToBottom();
      return;
    }
    if (!appended && !grew) return;
    // The feed's first rows: put the reader back where they left this
    // agent, or open at the newest when there is nowhere to go back to.
    if (!restoredRef.current) {
      if (seekSaved(el)) return;
      restoredRef.current = true;
      updateFollowing(true);
      scrollToBottom();
      return;
    }
    // A turn's message landing. A long one would push its own start off the
    // top if the bottom stayed pinned, so the reader lands at the start of
    // the reply instead and reads down; following resumes when they reach
    // the bottom. A reply that fits under the fold pins the bottom as usual,
    // and so does one the reader already followed down as it streamed.
    if (tailing && landed && !streamedTurnIdsRef.current.has(landed.id)) {
      if (replyStartIfTall(el, landed.id) !== null) {
        cancelTail();
        anchoredRef.current = Date.now();
        anchorTurnRef.current = landed.id;
        updateFollowing(false);
        // A jump, not a smooth scroll: the first scroll events of a smooth
        // one still read as "at the bottom" and would re-arm following.
        alignReplyStart(el, landed.id);
        return;
      }
    }
    if (tailing) {
      updateFollowing(true);
      setPendingBelow(false);
      followBottom();
    } else {
      updateFollowing(false);
      if (appended) setPendingBelow(true);
    }
  }, [
    agentId,
    isFollowing,
    updateFollowing,
    scrollToBottom,
    followBottom,
    cancelTail,
    seekSaved,
    entries,
    visibleEntries,
  ]);

  // Agent switch. AgentPane keys this pane by agent id, so in practice a
  // switch remounts it and the state above is already fresh; this covers
  // the same instance being handed a different agent.
  const shownAgentRef = useRef(agentId);
  useEffect(() => {
    if (shownAgentRef.current === agentId) return;
    shownAgentRef.current = agentId;
    savedPositionRef.current = readChatScrollPosition(agentId);
    restoredRef.current = false;
    seekingRef.current = false;
    seekPagesRef.current = 0;
    updateFollowing(savedPositionRef.current?.following ?? true);
    setPendingBelow(false);
    lastEntryIdRef.current = null;
    lastEntryKeyRef.current = null;
    seenEntryIdsRef.current = new Set();
    settledTurnIdsRef.current = new Set();
    streamedTurnIdsRef.current = new Set();
    anchoredRef.current = 0;
    olderLoadRef.current = null;
  }, [agentId, updateFollowing]);

  const wasActiveRef = useRef(active);
  useEffect(() => {
    const becameActive = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (becameActive && isFollowing()) scrollToBottom();
  }, [active, isFollowing, scrollToBottom]);

  // A jump to one block (a sidebar row's running turn, a `?block=` link):
  // the reader is put at that block and held there, as at the start of a
  // tall reply — the bottom stops pinning until they scroll down to it.
  // Declared after the effects above so a jump on the feed's first rows
  // wins over opening at the newest.
  useBlockJump(
    scrollRef,
    () => {
      cancelTail();
      anchoredRef.current = Date.now();
      anchorTurnRef.current = null;
      updateFollowing(false);
      setPendingBelow(false);
      return placeRef.current?.suspend();
    },
    (id) => {
      placeRef.current?.takeHere();
      const scroller = scrollRef.current;
      const node = scroller && findEntryNode(scroller, id);
      const viewport = scroller?.getBoundingClientRect();
      const target = node?.getBoundingClientRect();
      if (
        !target ||
        !viewport ||
        target.bottom <= viewport.top ||
        target.top >= viewport.bottom
      ) {
        setContextJumpId(null);
      }
    }
  );

  // Only the rows near the view render (see useWindowedRows). The rows this
  // pane scrolls to itself must be there wherever they are: a `?block=`
  // jump's target, and the rows a reader is put back against on return.
  // Header shortcuts and deep links can name a block outside loaded pages.
  // Seek until it arrives; useBlockJump will scroll once its pinned row mounts.
  useEffect(() => {
    if (
      active &&
      jumpBlockId &&
      hasOlder &&
      !isFetchingOlder &&
      !feed.error &&
      !entries.some((entry) => entry.id === jumpBlockId)
    )
      fetchOlder();
  }, [
    active,
    jumpBlockId,
    hasOlder,
    isFetchingOlder,
    feed.error,
    entries,
    fetchOlder,
  ]);
  const [contextJumpId, setContextJumpId] = useState<string | null>(null);
  useEffect(() => {
    if (!contextJumpId) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    // Leave the original unobscured, including a first/very tall message
    // that cannot be scrolled below the floating drawer. Keep its local
    // selection/open state and restore it once the reader moves away.
    let reached = false;
    const check = () => {
      const node = findEntryNode(scroller, contextJumpId);
      const viewport = scroller.getBoundingClientRect();
      const target = node?.getBoundingClientRect();
      const visible =
        target && target.bottom > viewport.top && target.top < viewport.bottom;
      if (visible) reached = true;
      else if (reached) setContextJumpId(null);
    };
    scroller.addEventListener("scroll", check, { passive: true });
    const observer = new MutationObserver(check);
    observer.observe(scroller, { childList: true, subtree: true });
    check();
    return () => {
      scroller.removeEventListener("scroll", check);
      observer.disconnect();
    };
  }, [contextJumpId]);

  const restoreIds = restoredRef.current
    ? null
    : (savedPositionRef.current?.anchors.map((a) => a.entryId).join("\n") ??
      null);
  const pinnedIds = useMemo(() => {
    const ids = new Set<string>(restoreIds ? restoreIds.split("\n") : []);
    if (jumpBlockId) ids.add(jumpBlockId);
    return ids;
  }, [jumpBlockId, restoreIds]);

  // Inspecting one turn uses the existing deep link. Return the reader to
  // their place when closing it, even if the turn finished in the meantime.
  const beforeInspection = useRef<{
    top: number;
    following: boolean;
    id: string;
  } | null>(null);
  useLayoutEffect(() => {
    const saved = beforeInspection.current;
    if (!saved || saved.id === jumpBlockId) return;
    beforeInspection.current = null;
    if (jumpBlockId || !scrollRef.current) return;
    cancelTail();
    anchoredRef.current = 0;
    if (saved.following) scrollToBottom();
    else {
      scrollRef.current.scrollTop = saved.top;
      updateFollowing(false);
      placeRef.current?.takeHere();
    }
  }, [jumpBlockId, cancelTail, scrollToBottom, updateFollowing]);

  // ---- unread: mark read while visible and focused --------------------------
  // markRead itself is a no-op while nothing is unread.
  const upTo = latestAgentBlockId(entries);
  useEffect(() => {
    if (!active) return;
    const attempt = () => {
      if (document.hidden) return;
      if (typeof document.hasFocus === "function" && !document.hasFocus()) {
        return;
      }
      markRead(upTo ?? undefined);
    };
    attempt();
    window.addEventListener("focus", attempt);
    document.addEventListener("visibilitychange", attempt);
    return () => {
      window.removeEventListener("focus", attempt);
      document.removeEventListener("visibilitychange", attempt);
    };
  }, [active, markRead, upTo]);

  // ---- actions --------------------------------------------------------------
  const [sendError, setSendError] = useState<string | null>(null);

  // The composer keeps its draft until this resolves; failures surface in
  // the composer itself, so nothing is set here on error. The mutate
  // functions are stable, unlike the mutation result objects, so these
  // callbacks survive the re-renders live stream updates cause.
  const { mutate: answerNow } = answer;
  const { mutateAsync: sendAsync } = send;
  // The composer always starts a normal conversation message.
  const onSend = useCallback(
    async (
      text: string,
      attachments: ChatUserAttachmentInput[],
      options?: {
        delivery?: "auto" | "queue" | "interrupt";
        task?: { id: string };
      }
    ): Promise<void> => {
      setSendError(null);
      const trimmed = text.trim();
      if (
        attachments.length === 0 &&
        trimmed.startsWith("/") &&
        DISPATCH_SLASH_COMMAND_NAMES.has(trimmed.slice(1))
      ) {
        onDispatchCommand(trimmed.slice(1));
        return;
      }
      // Sending is a return to the bottom, even from the start of a tall
      // reply or a jumped-to row: drop that hold, or isFollowing() stays
      // false and the reader's own message lands out of sight.
      anchoredRef.current = 0;
      anchorTurnRef.current = null;
      updateFollowing(true);
      setPendingBelow(false);
      if (isFollowing()) followBottom();
      else scrollToBottom();
      await sendAsync({
        text,
        attachments,
        ...(postTo ? { to: postTo } : {}),
        ...(options?.delivery ? { delivery: options.delivery } : {}),
        ...(options?.task ? { task: options.task } : {}),
      });
    },
    [
      followBottom,
      isFollowing,
      onDispatchCommand,
      postTo,
      scrollToBottom,
      sendAsync,
      updateFollowing,
    ]
  );

  const uploadFile = useCallback(
    (file: File) => {
      if (!agentId) return Promise.reject(new Error("No agent selected."));
      return uploadAgentFile(agentId, file, { source: "user", inject: false });
    },
    [agentId]
  );

  const onAnswer = useCallback(
    (
      blockId: string,
      option: BlockOption,
      attachments?: ChatUserAttachmentInput[]
    ) => {
      setSendError(null);
      answerNow(
        {
          blockId,
          value: option.value ?? option.label,
          label: option.label,
          ...(attachments?.length ? { attachments } : {}),
        },
        { onError: (err) => setSendError(err.message) }
      );
    },
    [answerNow]
  );

  const { mutate: submitFormNow } = submitForm;
  const onSubmitForm = useCallback(
    (blockId: string, values: Record<string, string | number | boolean>) => {
      setSendError(null);
      submitFormNow(
        { blockId, values },
        { onError: (err) => setSendError(err.message) }
      );
    },
    [submitFormNow]
  );

  const { mutate: setBlockStateNow } = setBlockState;
  const onSetBlockState = useCallback(
    (blockId: string, patch: BlockStatePatch) => {
      setSendError(null);
      setBlockStateNow(
        { blockId, state: patch },
        { onError: (err) => setSendError(err.message) }
      );
    },
    [setBlockStateNow]
  );

  // The post the agent never took, sent again. Only one can be in flight
  // at a time in practice, but the set keeps the row that is retrying
  // distinct from the others when a few failed together.
  const { mutate: retryNow } = retry;
  const { mutate: retryTurnNow } = retryTurn;
  const { mutate: resendAfterSignInNow } = resendAfterSignIn;
  const retrying = useMemo(
    () =>
      new Set([
        ...(retry.isPending && retry.variables ? [retry.variables] : []),
        ...(retryTurn.isPending && retryTurn.variables
          ? [retryTurn.variables]
          : []),
        ...(resendAfterSignIn.isPending && resendAfterSignIn.variables
          ? [resendAfterSignIn.variables]
          : []),
      ]),
    [
      retry.isPending,
      retry.variables,
      retryTurn.isPending,
      retryTurn.variables,
      resendAfterSignIn.isPending,
      resendAfterSignIn.variables,
    ]
  );
  const onRetryDelivery = useCallback(
    (blockId: string) => {
      setSendError(null);
      setRetried((ids) => (ids.has(blockId) ? ids : new Set(ids).add(blockId)));
      retryNow(blockId, {
        onError: (err) =>
          setSendError(`Couldn't send that message again: ${err.message}`),
      });
    },
    [retryNow]
  );

  // A failed turn run again: the agent picks up where the turn broke off.
  const onRetryTurn = useCallback(
    (blockId: string) => {
      setSendError(null);
      retryTurnNow(blockId, {
        onError: (err) =>
          setSendError(`Couldn't retry that turn: ${err.message}`),
      });
    },
    [retryTurnNow]
  );

  // Signed in again: the agent restarts on the new sign-in and the turn's
  // message goes to it once more.
  const onResendAfterSignIn = useCallback(
    (blockId: string) => {
      setSendError(null);
      resendAfterSignInNow(blockId, {
        onError: (err) =>
          setSendError(`Couldn't send that message again: ${err.message}`),
      });
    },
    [resendAfterSignInNow]
  );

  const { mutate: toggleReactionNow } = reaction;
  const onToggleReaction = useCallback(
    (blockId: string, emoji: string, remove: boolean) => {
      setSendError(null);
      // The pane's one error line is shared with sends, so say what failed.
      toggleReactionNow(
        { blockId, emoji, remove },
        {
          onError: (err) =>
            setSendError(
              `Couldn't ${remove ? "remove" : "add"} your ${emoji} reaction: ${err.message}`
            ),
        }
      );
    },
    [toggleReactionNow]
  );

  const settingBlockStateId = setBlockState.isPending
    ? (setBlockState.variables?.blockId ?? null)
    : null;

  const { ctx } = useChatFeedContext({
    agentId,
    rootId,
    agent,
    openLightbox,
    onOpenPath,
    onToggleReaction,
    onOpenThread,
    onSubmitForm,
    onSetBlockState,
    settingBlockStateId,
    onRetryDelivery,
    onRetryTurn,
    onResendAfterSignIn,
    retrying,
    agentNames: feed.agentNames,
  });

  const disabledReason = composerDisabledReason(agent, {
    isLoading: feed.isLoading,
    error: feed.error,
  });
  // A starting agent takes a draft, but answers and block toggles wait.
  const waitReason = composerWaitReason(agent);
  const answeringBlockId = answer.isPending
    ? (answer.variables?.blockId ?? null)
    : null;
  const submittingBlockId = submitForm.isPending
    ? (submitForm.variables?.blockId ?? null)
    : null;

  const mentionables = useMemo(() => mentionablesOf(ctx), [ctx]);
  const newestTurn = useMemo(() => newestTurnEntry(ownEntries), [ownEntries]);
  const turnRunning = Boolean(agent?.currentTurn);
  const liveBackground =
    !showBackground &&
    newestTurn?.block.turn &&
    !newestTurn.block.turn.settled &&
    backgroundLabel(newestTurn)
      ? newestTurn
      : undefined;
  const activity = inspecting ?? liveBackground;
  const tasks = useMemo(
    () => latestTurnPlan(ownEntries.filter((entry) => !backgroundLabel(entry))),
    [ownEntries]
  );
  const tasksOpen = tasks.some((t) => t.status !== "completed");
  const [tasksExpanded, setTasksExpanded] = useState(!isMobile);
  // Only a turn still running is live; a settled one, or one older than a
  // turn running in a thread, defers to the usage report read at each turn
  // boundary.
  const liveUsage =
    newestTurn?.block.turn && !newestTurn.block.turn.settled
      ? (newestTurn.block.turn.usage ?? null)
      : null;
  const turnKey = `${newestTurn?.block.id ?? ""}:${turnRunning}`;

  return (
    <MotionConfig reducedMotion="user">
      <div
        className="relative flex h-full min-h-0 min-w-0 max-w-full overflow-hidden bg-background"
        data-chat-surface=""
        data-testid="chat-pane"
        data-parent-mode={quiet}
      >
        <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {showLastMessage && !compact && (
            <div
              className="pointer-events-none absolute inset-x-0 top-0 z-raised"
              data-testid="request-context-overlay"
              style={{ visibility: contextJumpId ? "hidden" : undefined }}
            >
              <RequestContext
                attachmentContext={ctx}
                entries={ownEntries}
                hasOlder={feed.hasOlder}
                loading={feed.isLoading || feed.isFetchingOlder}
                error={feed.error}
                loadOlder={feed.loadOlder}
                onJump={(id) => {
                  if (agentId) {
                    setContextJumpId(id);
                    jumpToRequest(
                      agentId,
                      { blockId: id, threadId: null },
                      "smooth"
                    );
                  }
                }}
              />
            </div>
          )}
          <div className="relative min-h-0 flex-1">
            <div
              ref={scrollRef}
              data-chat-scroll=""
              data-testid="chat-scroll"
              onScroll={onScroll}
              // Images in the feed size themselves after they load; keep the
              // bottom pinned when that happens while following.
              onLoadCapture={() => {
                if (isFollowing()) followBottom();
              }}
              className="stream-surfaces-flat h-full min-w-0 max-w-full overflow-x-hidden overflow-y-auto overscroll-contain py-2 [overflow-anchor:none] [container:post-column/inline-size]"
            >
              <div ref={contentRef} className="min-w-0 max-w-full">
                {feed.hasOlder ? (
                  <div className="mb-1 flex justify-center px-4">
                    <Button
                      type="button"
                      size="xs"
                      onClick={loadOlder}
                      disabled={feed.isFetchingOlder}
                    >
                      {feed.isFetchingOlder ? "Loading…" : "Load older"}
                    </Button>
                  </div>
                ) : null}
                {feed.error ? (
                  <Alert
                    className="mx-4 mb-3"
                    data-testid="chat-feed-error"
                    title={`Couldn’t load the chat: ${feed.error.message}`}
                    action={{
                      label: "Retry",
                      onClick: feed.refetch,
                      testId: "chat-feed-retry",
                    }}
                  />
                ) : null}
                {/* An agent's stream needs no empty prompt: its launch card
                    arrives with it, and a prompt shown until then would
                    only flash. */}
                {!feed.isLoading && !feed.error && !agentId ? (
                  <div
                    className={cn(
                      "flex flex-col items-center justify-center gap-2 px-6 text-center text-body-md text-muted-foreground",
                      visibleEntries.length === 0 ? "h-full" : "mb-4 py-6"
                    )}
                    data-testid="chat-empty"
                  >
                    <MessageSquare className="h-8 w-8" />
                    <div>Select an agent to start chatting.</div>
                  </div>
                ) : null}
                {visibleEntries.length > 0 ||
                (agentId && !feed.isLoading && !feed.error) ? (
                  <ChatFeed
                    entries={visibleEntries}
                    ctx={ctx}
                    answeringBlockId={answeringBlockId}
                    submittingBlockId={submittingBlockId}
                    answersDisabled={
                      disabledReason !== null || waitReason !== null
                    }
                    onAnswer={onAnswer}
                    scrollRef={scrollRef}
                    pinnedIds={pinnedIds}
                    isFollowing={isFollowingContentChange}
                    followBottom={followBottom}
                    placeRef={placeRef}
                  />
                ) : null}
              </div>
            </div>
            <AnimatePresence>
              {!following && (farFromBottom || pendingBelow) ? (
                <motion.div
                  key="jump-to-bottom"
                  className="dispatch-chat-jump pointer-events-none absolute bottom-3 right-3"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.16, ease: "easeOut" }}
                >
                  <IconButton
                    label={
                      pendingBelow
                        ? "New messages, jump to bottom"
                        : "Jump to bottom"
                    }
                    tooltip={pendingBelow ? "New messages" : "Jump to bottom"}
                    data-testid="chat-jump-to-bottom"
                    data-pending={pendingBelow ? "true" : undefined}
                    className="pointer-events-auto relative rounded-full border border-foreground/tint-strong bg-[hsl(var(--accent))] text-foreground shadow-elev-jump backdrop-blur transition-[color,background-color,border-color,box-shadow] duration-300 ease-in-out hover:border-foreground/line-strong hover:bg-muted hover:shadow-elev-jump-hover"
                    onClick={jumpToBottom}
                  >
                    <ArrowDown />
                    {pendingBelow ? (
                      <span
                        aria-hidden="true"
                        className="absolute right-1 top-1 h-2 w-2 rounded-full bg-status-working ring-2 ring-background"
                      />
                    ) : null}
                  </IconButton>
                </motion.div>
              ) : null}
            </AnimatePresence>
          </div>
          <div
            className={cn(
              "relative min-w-0 max-w-full shrink-0 overflow-hidden has-[[data-composer-reader]]:flex has-[[data-composer-reader]]:min-h-0 has-[[data-composer-reader]]:z-raised has-[[data-composer-reader]]:shrink has-[[data-composer-reader]]:flex-col [&>:not(form)]:shrink-0 border-t border-foreground/tint-strong bg-background px-3 pt-2 md:px-4 md:pt-3",
              isMobile ? "pb-2" : "pb-3"
            )}
          >
            {sendError ? (
              <div className="mb-1.5 flex items-center gap-2">
                <span
                  role="alert"
                  className="truncate text-label-sm text-danger"
                >
                  {sendError}
                </span>
              </div>
            ) : null}
            {agentId ? (
              <PermissionRequests
                agentId={agentId}
                active={active && !openThreadId}
              />
            ) : null}
            {tasksOpen ? (
              <TasksStrip
                items={tasks}
                open={tasksExpanded}
                onOpenChange={setTasksExpanded}
              />
            ) : null}
            <ChatComposer
              agentId={agentId}
              onSend={onSend}
              feedTailId={visibleEntries.at(-1)?.id ?? null}
              uploadFile={uploadFile}
              disabledReason={disabledReason}
              waitReason={waitReason}
              sending={send.isPending}
              autoFocus={active && !isMobile && !openThreadId}
              mentionables={mentionables}
              defaultRecipients={
                agentId
                  ? [
                      {
                        id: agentId,
                        name: agentDisplayName(agentId, ctx),
                      },
                    ]
                  : undefined
              }
              slashCommands={slashCommands}
              onDispatchCommand={onDispatchCommand}
              canQueue={Boolean(agentId)}
              activity={
                agentId && (composerId || !activity) ? (
                  <ComposerActivity agentId={agentId} />
                ) : activity && agentId ? (
                  <BackgroundActivity
                    entry={activity}
                    open={!!inspecting}
                    onToggle={() => {
                      if (inspecting) {
                        setSearchParams(
                          (old) => {
                            const next = new URLSearchParams(old);
                            next.delete(BLOCK_PARAM);
                            return next;
                          },
                          { replace: true }
                        );
                      } else {
                        beforeInspection.current = {
                          top: scrollRef.current?.scrollTop ?? 0,
                          following: isFollowing(),
                          id: activity.id,
                        };
                        jumpToRequest(agentId, {
                          blockId: activity.id,
                          threadId: null,
                        });
                      }
                    }}
                  />
                ) : null
              }
              action={
                <StopTurnButton
                  agents={agents.length ? agents : agent ? [agent] : []}
                  selectedAgentId={agentId}
                  selectedAgentOnly
                  onError={setSendError}
                />
              }
              footer={
                !agentId || agent ? (
                  <ComposerMeta
                    agentId={agentId}
                    agent={agent}
                    active={active}
                    liveUsage={liveUsage}
                    turnKey={turnKey}
                    usageControlRef={usagePopover}
                    modelControl={
                      agentId && agent ? (
                        <ComposerModelControl
                          agentId={agentId}
                          agent={agent}
                          active={active}
                        />
                      ) : null
                    }
                  />
                ) : null
              }
            />
            {agentId ? (
              <AgentMcpDialog
                key={agentId}
                controlRef={mcpInventory}
                agentId={agentId}
                active={active}
                online={agent?.status === "running"}
              />
            ) : null}
          </div>
        </div>
      </div>
    </MotionConfig>
  );
}
