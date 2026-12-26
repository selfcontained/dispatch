import { useAtomValue } from "jotai";
import { streamTextSizeAtom } from "@/lib/store";
import { useDeliveryAgents } from "@/hooks/use-agent-tree";
/**
 * The thread behind one block, Slack-style: a panel to the right of the
 * stream (a full-width sheet on a phone) showing the root block, its
 * replies, and a composer whose posts reply under the root. Questions and
 * forms for the user also appear in the main stream.
 */
import { type Mentionable } from "@/lib/mentions";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { Block, BlockOption } from "@dispatch/shared";
import { ArrowLeft, X } from "lucide-react";

import {
  FindingChangeEntry,
  findingChange,
} from "@/components/app/chat/block-bodies";

import { type ChatUserAttachmentInput } from "@/components/app/chat/chat-attachments";
import { StopTurnButton } from "./stop-turn-button";
import { PermissionRequests } from "./permission-requests";
import { ComposerActivity } from "./turn/composer-activity";
import {
  isComposerPlaceholder,
  usePlaceholderId,
} from "./turn/composer-activity-context";
import { ChatComposer } from "@/components/app/chat/chat-composer";
import {
  BlockView,
  agentDisplayName,
  blockAuthor,
  type FeedContext,
  mentionablesOf,
} from "@/components/app/chat/chat-entries";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { IconButton } from "@/components/ui/icon-button";
import { Hint } from "@/components/ui/tooltip";
import { useBlockJump } from "@/hooks/use-block-jump";
import { useMarkThreadRead, usePostBlock, useThread } from "@/hooks/use-stream";
import { BLOCK_PARAM } from "@/lib/agent-routes";
import { uploadAgentFile } from "@/lib/file-upload";
import { cn } from "@/lib/utils";

import { ChatRowStateContext, type ChatRowState } from "./chat-row-state";
import { useWindowedRows, WindowGap } from "./windowed-rows";

/** How long a jump outranks the panel's own open-at-the-top and follow. */
const JUMP_HOLD_MS = 1000;
/** The row a finding's latest change renders in, among its comments. */
const CHANGE_ROW_KEY = "finding-change";

/** Posts by one author this close together share a header, as in the feed. */
const GROUP_WINDOW_MS = 5 * 60 * 1000;

/** What the thread is about, in a few words: the root's text, or its kind. */
/** Markdown's marks, off a line that is shown as plain text. */
function plainLine(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|\s)[*_](\S(?:.*?\S)?)[*_](?=\s|$)/g, "$1$2")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function threadSubject(root: Block): string {
  const text = plainLine(root.text);
  if (text) return text.length > 70 ? `${text.slice(0, 69).trimEnd()}…` : text;
  if (root.kind === "finding") return root.data.title;
  if (root.kind === "review" && root.data && "summary" in root.data) {
    const summary = plainLine(String(root.data.summary ?? ""));
    return summary.length > 70 ? `${summary.slice(0, 69).trimEnd()}…` : summary;
  }
  return (
    {
      visualization_group:
        root.kind === "visualization_group"
          ? (root.data.title ?? "Visualizations")
          : "Visualizations",
      metric: root.kind === "metric" ? root.data.title : "Metric",
      chart: root.kind === "chart" ? root.data.title : "Chart",
      text: "",
      question: "a question",
      form: "a form",
      secret: "a secret request",
      file: "a file",
      link: "a link",
      review: "a review",
      finding: "a finding",
      task: "Task",
      tasks: "a task list",
      launch: "",
    }[root.kind] ?? ""
  );
}

/**
 * Whether each reply continues the one above it: same author within the
 * grouping window. The root always opens the panel with a full header.
 */
export function groupReplies(
  replies: readonly Block[],
  ctx: FeedContext
): boolean[] {
  let last: { key: string; at: number } | null = null;
  return replies.map((reply) => {
    const key = blockAuthor(reply, ctx).key;
    const at = Date.parse(reply.createdAt);
    const grouped =
      last !== null &&
      last.key === key &&
      Number.isFinite(at) &&
      at - last.at <= GROUP_WINDOW_MS;
    last = { key, at: Number.isFinite(at) ? at : 0 };
    return grouped;
  });
}

/** What the drawer's header says over a thread page: a title and a line under it. */
export function threadTitle(
  root: Block | null,
  finding: boolean,
  nameOf: (agentId: string) => string
): { title: string; subtitle: string } {
  if (!root) return { title: finding ? "Finding" : "Thread", subtitle: "" };
  const by =
    root.author.kind === "system"
      ? "Dispatch system"
      : root.author.kind === "agent"
        ? nameOf(root.author.agentId)
        : "you";
  if (root.kind === "finding") {
    return { title: "Finding", subtitle: `in the review by ${by}` };
  }
  if (root.kind === "review") return { title: "Review", subtitle: `by ${by}` };
  if (root.kind === "launch") {
    const launcher = root.launchedByAgentId
      ? nameOf(root.launchedByAgentId)
      : "you";
    return {
      title: root.toAgentId ? nameOf(root.toAgentId) : "Thread",
      subtitle: `launched by ${launcher}`,
    };
  }
  const subject = threadSubject(root);
  return { title: "Thread", subtitle: subject ? `${by}: ${subject}` : by };
}

export type ThreadPanelProps = {
  /** The page's agent: owns the files a reply attaches. */
  agentId: string;
  /** The root of its lineage: the stream the thread lives in. */
  rootId: string;
  blockId: string;
  /**
   * A block shown in this thread whose own thread is open over it (a
   * finding on its review), from `?finding=`: the panel is that thread.
   */
  findingId?: string | null;
  ctx: FeedContext;
  /** Why nothing can be posted right now, or null. */
  disabledReason: string | null;
  /** Why a reply can be drafted but not yet sent, or null. */
  waitReason?: string | null;
  isMobile: boolean;
  onClose: () => void;
  onAnswer: (
    blockId: string,
    option: BlockOption,
    attachments?: ChatUserAttachmentInput[]
  ) => void;
  answeringBlockId: string | null;
  submittingBlockId: string | null;
  /**
   * Render the panel's own header (title, back/close). Off inside the
   * drawer, whose chrome carries the title and the way back.
   */
  chrome?: boolean;
  /** A containing dismissal layer owns Escape instead of this panel. */
  escapeHandledByParent?: boolean;
  /** A failed action to show above the composer. */
  error?: string | null;
  /**
   * Who the reply composer can name, in place of the tree read from the
   * feed context: a task's stream names the task's agents.
   */
  mentionables?: readonly Mentionable[];
};

/**
 * The feed's context, plus the names the thread carries for agents neither
 * the directory nor the feed has (an archived agent that only replied here).
 */
export function withThreadNames(
  ctx: FeedContext,
  names: Readonly<Record<string, string>> | undefined
): FeedContext {
  if (!names) return ctx;
  const missing = Object.entries(names).filter(
    ([id, name]) => ctx.names?.[id] !== name && !ctx.peers?.[id]
  );
  if (missing.length === 0) return ctx;
  return { ...ctx, names: { ...ctx.names, ...Object.fromEntries(missing) } };
}

export function ThreadPanel({
  agentId,
  rootId,
  blockId,
  findingId = null,
  ctx: feedCtx,
  disabledReason,
  waitReason = null,
  isMobile,
  onClose,
  onAnswer,
  answeringBlockId,
  submittingBlockId,
  chrome = true,
  escapeHandledByParent = false,
  error = null,
  mentionables: mentionablesOverride,
}: ThreadPanelProps): JSX.Element {
  // A starting agent takes a draft, but answers and block toggles wait.
  const answersDisabled = disabledReason !== null || waitReason !== null;
  // With a finding open over it, the panel is the finding's own thread:
  // the finding in full, its status controls, and its discussion.
  const threadBlockId = findingId ?? blockId;
  const deliveryAgents = useDeliveryAgents();
  const [stopError, setStopError] = useState<string | null>(null);
  useEffect(() => setStopError(null), [rootId, threadBlockId]);
  const hasActiveWork = deliveryAgents.some(
    (agent) =>
      agent.status === "running" &&
      (agent.inputState?.active ?? Boolean(agent.currentTurn))
  );
  useEffect(() => {
    if (!hasActiveWork) setStopError(null);
  }, [hasActiveWork]);
  const thread = useThread(rootId, threadBlockId);
  const ctx = useMemo(
    () => withThreadNames(feedCtx, thread.agentNames),
    [feedCtx, thread.agentNames]
  );
  const post = usePostBlock(rootId);
  const { mutateAsync: postAsync } = post;
  const finding = thread.root?.kind === "finding";
  const placeholderId = usePlaceholderId();
  const replies = useMemo(
    () =>
      placeholderId
        ? thread.replies.filter(
            (reply) => !isComposerPlaceholder(reply, placeholderId)
          )
        : thread.replies,
    [thread.replies, placeholderId]
  );
  const grouped = useMemo(() => groupReplies(replies, ctx), [ctx, replies]);
  // A finding's latest change is part of its discussion: who settled or
  // reopened it, and when, among the comments at the time it happened.
  const change = thread.root ? findingChange(thread.root) : null;
  const changeAt = change
    ? replies.filter((reply) => reply.createdAt <= change.at).length
    : -1;
  const changeEntry = change ? (
    <FindingChangeEntry
      record={change.record}
      authorName={(by) =>
        by.kind === "system"
          ? "Dispatch system"
          : by.kind === "user"
            ? "you"
            : agentDisplayName(by.agentId, ctx)
      }
    />
  ) : null;
  const derivedMentionables = useMemo(() => mentionablesOf(ctx), [ctx]);
  const mentionables = mentionablesOverride ?? derivedMentionables;
  const groupedById = useMemo(
    () => new Map(replies.map((reply, index) => [reply.id, grouped[index]])),
    [grouped, replies]
  );

  // Seeing the discussion is reading it: agent comments in view lose their
  // unread mark.
  const markRead = useMarkThreadRead(rootId);
  const { mutate: markReadNow, isPending: marking } = markRead;
  const unseen = replies.some(
    (reply) => reply.author.kind === "agent" && reply.readAt === null
  );
  useEffect(() => {
    if (!unseen || marking) return;
    markReadNow({ blockId: threadBlockId });
  }, [unseen, marking, threadBlockId, markReadNow]);

  const onSend = useCallback(
    async (
      text: string,
      attachments: ChatUserAttachmentInput[],
      options?: {
        delivery?: "auto" | "queue" | "interrupt";
        task?: { id: string };
      }
    ): Promise<void> => {
      setStopError(null);
      await postAsync({
        text,
        attachments,
        replyTo: threadBlockId,
        ...options,
      });
    },
    [threadBlockId, postAsync]
  );

  const uploadFile = useCallback(
    (file: File) =>
      uploadAgentFile(agentId, file, { source: "user", inject: false }),
    [agentId]
  );

  const textSize = useAtomValue(streamTextSizeAtom);

  // The page opens at its top: the review, the finding, the post the
  // thread is under. A reply that lands while it is open scrolls into
  // view at the bottom.
  const scrollRef = useRef<HTMLDivElement>(null);
  // The windowed replies hold the place from wherever a jump put the
  // reader (set below, once the windowing is set up).
  const takePlaceRef = useRef<(() => void) | null>(null);
  const jumpedRef = useBlockJump(scrollRef, undefined, () =>
    takePlaceRef.current?.()
  );

  // A long discussion renders only the replies near the view (see
  // useWindowedRows); a jump's target renders wherever it is. The finding's
  // latest change sits among the replies as a row of its own.
  const [searchParams] = useSearchParams();
  const jumpBlockId = searchParams.get(BLOCK_PARAM);
  const pinnedIds = useMemo(
    () => new Set(jumpBlockId ? [jumpBlockId] : []),
    [jumpBlockId]
  );
  const rowKeys = useMemo(() => {
    const keys = replies.map((reply) => reply.id);
    if (change) keys.splice(changeAt, 0, CHANGE_ROW_KEY);
    return keys;
  }, [replies, change, changeAt]);
  const windowed = useWindowedRows({
    scrollRef,
    keys: rowKeys,
    align: "start",
    pinned: pinnedIds,
    cacheKey: `thread:${threadBlockId}`,
    anchorable: (key) => key !== CHANGE_ROW_KEY,
  });
  takePlaceRef.current = windowed.takePlace;
  const repliesById = useMemo(
    () => new Map(replies.map((reply, index) => [reply.id, { reply, index }])),
    [replies]
  );
  // Disclosures inside a reply outlive the reply scrolling out of view.
  const rowStates = useRef(new Map<string, ChatRowState>());
  const rowState = (id: string): ChatRowState => {
    let state = rowStates.current.get(id);
    if (!state) {
      state = new Map();
      rowStates.current.set(id, state);
    }
    return state;
  };
  const replyCount = replies.length;
  const seenRepliesRef = useRef<{ blockId: string; count: number } | null>(
    null
  );
  const loadedRootId = thread.root?.id ?? null;
  useEffect(() => {
    // The page's first load is where it opens, not replies arriving: the
    // count to follow from is taken once the thread is here.
    if (loadedRootId !== threadBlockId) return;
    const el = scrollRef.current;
    const seen = seenRepliesRef.current;
    // A jump to a reply (see useBlockJump) that just landed with this
    // update keeps the reader on it; later replies scroll in as usual.
    const jump = jumpedRef.current;
    const jumped = jump !== null && Date.now() - jump.at < JUMP_HOLD_MS;
    if (!seen || seen.blockId !== threadBlockId) {
      seenRepliesRef.current = { blockId: threadBlockId, count: replyCount };
      if (el && !jumped) el.scrollTop = 0;
      return;
    }
    if (replyCount > seen.count && el && !jumped) {
      el.scrollTop = el.scrollHeight;
    }
    seen.count = replyCount;
  }, [replyCount, threadBlockId, loadedRootId, jumpedRef]);

  // Panels with parent-owned Escape delegate to the containing layer, so
  // nested menus and findings do not also dismiss their parent panel.
  useEffect(() => {
    if (escapeHandledByParent) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Handled here: the sheet this may sit in stays open.
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [escapeHandledByParent, onClose]);

  return (
    <aside
      className={cn(
        "flex min-h-0 flex-1 flex-col",
        chrome && "bg-background",
        chrome &&
          (isMobile
            ? "absolute inset-0 z-raised"
            : "w-[26rem] shrink-0 border-l border-border-subtle")
      )}
      onKeyDownCapture={(event) => {
        // ProseMirror prevents raw Escape at the editor target even without an
        // open suggestion. A panel that owns Escape handles that case first.
        if (
          !escapeHandledByParent &&
          event.key === "Escape" &&
          !event.defaultPrevented &&
          event.target instanceof Element &&
          event.target.closest('[data-chat-composer][aria-expanded="false"]')
        ) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
      data-escape-owner={escapeHandledByParent ? undefined : ""}
      role="complementary"
      aria-label={finding ? "Finding" : "Thread"}
      data-chat-surface=""
      data-testid="chat-thread-panel"
      data-block-id={blockId}
      data-finding-id={findingId ?? undefined}
      data-mobile={isMobile ? "true" : undefined}
    >
      {chrome ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle bg-surface-subtle px-3 py-2">
          {isMobile ? (
            <IconButton
              label="Back to the channel"
              data-testid="chat-thread-close"
              onClick={onClose}
            >
              <ArrowLeft aria-hidden="true" />
            </IconButton>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="text-heading-sm text-foreground">
              {finding ? "Finding" : "Thread"}
            </div>
            {finding ? (
              <Hint label="Back to the review">
                <Button
                  type="button"
                  variant="link"
                  size="inline"
                  className="max-w-full justify-start text-label-sm text-muted-foreground no-underline hover:underline"
                  data-testid="chat-thread-subject"
                  onClick={() => ctx.onOpenThread?.(blockId)}
                >
                  <span className="min-w-0 truncate">
                    ← in the review by{" "}
                    {thread.root ? blockAuthor(thread.root, ctx).name : ""}
                  </span>
                </Button>
              </Hint>
            ) : thread.root ? (
              <div
                className="truncate text-label-sm text-muted-foreground"
                data-testid="chat-thread-subject"
              >
                on {blockAuthor(thread.root, ctx).name}
                {threadSubject(thread.root)
                  ? `: ${threadSubject(thread.root)}`
                  : ""}
              </div>
            ) : null}
          </div>
          {isMobile ? null : (
            <IconButton
              label="Close thread"
              data-testid="chat-thread-close"
              onClick={onClose}
            >
              <X aria-hidden="true" />
            </IconButton>
          )}
        </div>
      ) : null}
      <div
        ref={scrollRef}
        className="stream-surfaces-flat min-h-0 flex-1 overflow-y-auto overscroll-contain py-2 [container:post-column/inline-size]"
        data-chat-scroll=""
        data-testid="chat-thread-scroll"
        data-stream-text-size={textSize}
      >
        {thread.error ? (
          <Alert
            className="mx-4 mb-3"
            data-testid="chat-thread-error"
            title={`Couldn’t load the thread: ${thread.error.message}`}
            action={{ label: "Retry", onClick: thread.refetch }}
          />
        ) : null}
        {thread.isLoading && !thread.root ? (
          <div
            className="px-4 py-6 text-center text-body-sm text-muted-foreground"
            data-testid="chat-thread-loading"
          >
            Loading the thread…
          </div>
        ) : null}
        {thread.root ? (
          <BlockView
            block={thread.root}
            grouped={false}
            ctx={ctx}
            answering={answeringBlockId === thread.root.id}
            submitting={submittingBlockId === thread.root.id}
            answersDisabled={answersDisabled}
            onAnswer={onAnswer}
            inThread
            threadRoot={blockId}
            highlightFindingId={findingId}
          />
        ) : null}
        {thread.root ? (
          <>
            {replies.length > 0 ? (
              <div
                className="mx-4 mt-2 border-t border-border-subtle pt-1 text-label-sm text-muted-foreground"
                data-testid="chat-thread-count"
              >
                {replies.length}{" "}
                {replies.length === 1
                  ? finding
                    ? "comment"
                    : "reply"
                  : finding
                    ? "comments"
                    : "replies"}
              </div>
            ) : null}
            <div
              ref={windowed.containerRef}
              {...windowed.containerProps}
              data-testid="chat-thread-replies"
            >
              {windowed.segments.flatMap((segment) =>
                segment.kind === "gap"
                  ? [<WindowGap key={segment.key} height={segment.height} />]
                  : rowKeys.slice(segment.from, segment.to).map((key) => {
                      if (key === CHANGE_ROW_KEY) {
                        return (
                          <div key={key} ref={windowed.measure(key)}>
                            {changeEntry}
                          </div>
                        );
                      }
                      const { reply, index } = repliesById.get(key)!;
                      return (
                        <div
                          key={key}
                          ref={windowed.measure(key)}
                          data-chat-entry-id={reply.id}
                          data-testid={
                            reply.turn ? "chat-thread-turn" : undefined
                          }
                          data-turn-id={reply.turn ? reply.id : undefined}
                        >
                          <ChatRowStateContext.Provider
                            value={rowState(reply.id)}
                          >
                            <BlockView
                              block={reply}
                              grouped={
                                // The change entry above breaks the run of posts.
                                index === changeAt
                                  ? false
                                  : (groupedById.get(reply.id) ?? false)
                              }
                              ctx={ctx}
                              answering={answeringBlockId === reply.id}
                              submitting={submittingBlockId === reply.id}
                              answersDisabled={answersDisabled}
                              onAnswer={onAnswer}
                              inThread
                            />
                          </ChatRowStateContext.Provider>
                        </div>
                      );
                    })
              )}
            </div>
          </>
        ) : null}
      </div>
      <div className="shrink-0 border-t border-foreground/tint-strong bg-background px-4 pb-3 pt-3 has-[[data-composer-reader]]:flex has-[[data-composer-reader]]:min-h-0 has-[[data-composer-reader]]:shrink has-[[data-composer-reader]]:flex-col has-[[data-composer-reader]]:overflow-hidden [&>:not(form)]:shrink-0">
        {error || stopError ? (
          <div
            role="alert"
            className="mb-1.5 truncate text-label-sm text-danger"
            data-testid="chat-thread-action-error"
          >
            {error ?? stopError}
          </div>
        ) : null}
        <PermissionRequests agentId={agentId} active />
        <ChatComposer
          // No persisted draft: a thread's half-typed reply is not worth
          // keeping across reloads, and sharing the agent's key would
          // swap drafts with the main composer.
          agentId={null}
          activity={
            <ComposerActivity agentId={agentId} threadId={threadBlockId} />
          }
          onSend={onSend}
          canQueue
          action={
            <StopTurnButton
              agents={deliveryAgents}
              selectedAgentId={agentId}
              onError={setStopError}
              onStart={() => setStopError(null)}
            />
          }
          uploadFile={uploadFile}
          disabledReason={disabledReason}
          waitReason={waitReason}
          sending={post.isPending}
          placeholder={
            finding ? "Comment on this finding…" : "Reply in thread…"
          }
          autoFocus={!isMobile}
          mentionables={mentionables}
          defaultRecipients={(thread.recipients ?? []).map((id) => ({
            id,
            name: agentDisplayName(id, ctx),
          }))}
        />
      </div>
    </aside>
  );
}
