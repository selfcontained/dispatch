import { AgentSessionLink } from "./agent-session-link";
/**
 * The Inbox tab of the right sidebar: the open questions and forms an agent
 * is waiting on, answerable in place, plus agent progress and produced links.
 * Everything here is derived from the stream (see use-inbox.ts); the
 * agent has no tool to write to it directly.
 */
import { useState, type MouseEvent } from "react";
import { useNavigate } from "react-router-dom";
import type { BlockOption } from "@dispatch/shared";
import { reviewFindings, reviewStatus } from "@dispatch/shared";
import { ChevronRight, GitPullRequest, InboxIcon } from "lucide-react";

import {
  findingsSummary,
  FormBlockBody,
  SecretBlockBody,
  QuestionOptions,
  REVIEW_STATUS,
  taskStatus,
} from "@/components/app/chat/block-bodies";
import { LinkAttachment } from "@/components/app/chat/chat-attachment-views";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { BlockShell } from "@/components/ui/block-shell";
import { Markdown } from "@/components/ui/markdown";
import { CountBubble } from "@/components/ui/count-bubble";
import { RowButton } from "@/components/ui/row-button";
import {
  useAnswerQuestion,
  useSetBlockState,
  useSubmitForm,
} from "@/hooks/use-stream";
import type {
  InboxInput,
  InboxReview,
  InboxChecklist,
  Inbox,
} from "@/hooks/use-inbox";
import { formatRelativeTime } from "@/lib/format";
import { agentRoute, THREAD_PARAM } from "@/lib/agent-routes";
import { LoadError } from "@/components/ui/async-boundary";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingSkeleton } from "@/components/ui/skeleton";

export type InboxPanelProps = {
  inbox: Inbox;
  /** The page's agent, whose questions these are. */
  agentName: string | null;
  /** Names the author of each input when it is not the page's agent. */
  agentNameById?: (agentId: string) => string;
  /** Why answers cannot be sent right now, or null. */
  disabledReason: string | null;
  /** Opens the block's thread as a page in the drawer. */
  onOpenBlock?: (blockId: string) => void;
};

function InboxSectionTitle({
  children,
  count,
}: {
  children: string;
  count?: number;
}): JSX.Element {
  return (
    <div className="flex items-center gap-2 px-3 pb-1.5 pt-3 section-label">
      {children}
      {count !== undefined && count > 0 ? <CountBubble count={count} /> : null}
    </div>
  );
}

/** Selecting message text must not activate its original-message action. */
function openOriginalMessage(
  event: MouseEvent<HTMLButtonElement>,
  open: ((blockId: string) => void) | undefined,
  blockId: string
) {
  const selection = event.currentTarget.ownerDocument.getSelection();
  if (
    event.detail > 0 &&
    selection &&
    !selection.isCollapsed &&
    (event.currentTarget.contains(selection.anchorNode) ||
      event.currentTarget.contains(selection.focusNode))
  )
    return;
  open?.(blockId);
}

function InboxAuthor({
  block,
  name,
}: {
  block: InboxInput | InboxReview | InboxChecklist;
  name: string | null;
}) {
  return (
    <span className="min-w-0 truncate">
      {block.author.kind === "agent" ? (
        <AgentSessionLink agentId={block.author.agentId} name={name} />
      ) : (
        "You"
      )}
    </span>
  );
}

function InboxInputCard({
  block,
  authorName,
  rootId,
  disabledReason,
  cancelError,
  onCancelError,
  onOpenBlock,
}: {
  block: InboxInput;
  authorName: string | null;
  rootId: string;
  disabledReason: string | null;
  cancelError: string | null;
  onCancelError: (message: string | null) => void;
  onOpenBlock?: (blockId: string) => void;
}): JSX.Element {
  const answer = useAnswerQuestion(rootId);
  const submit = useSubmitForm(rootId);
  const setState = useSetBlockState(rootId);
  const [error, setError] = useState<string | null>(null);
  const onAnswer = (option: BlockOption) => {
    setError(null);
    answer.mutate(
      {
        blockId: block.id,
        value: option.value ?? option.label,
        label: option.label,
      },
      { onError: (err) => setError(err.message) }
    );
  };
  const onSubmit = (values: Record<string, string | number | boolean>) => {
    setError(null);
    submit.mutate(
      { blockId: block.id, values },
      { onError: (err) => setError(err.message) }
    );
  };
  const onCancel = () => {
    setError(null);
    onCancelError(null);
    setState.mutate(
      { blockId: block.id, state: { cancellation: true } },
      { onError: (err) => onCancelError(err.message) }
    );
  };
  const actionPending =
    answer.isPending || submit.isPending || setState.isPending;
  return (
    <BlockShell
      level="ask"
      state="waiting"
      className="mx-3 mb-2"
      data-testid="inbox-input"
      data-block-id={block.id}
      data-kind={block.kind}
    >
      <div className="flex items-center justify-between gap-2 text-label-sm text-muted-foreground">
        <InboxAuthor block={block} name={authorName} />
        <Button
          type="button"
          variant="ghost"
          size="inline"
          className="shrink-0 underline-offset-2 hover:bg-transparent hover:underline"
          // An ask made in a thread opens that thread, where it was asked.
          onClick={(event) =>
            openOriginalMessage(event, onOpenBlock, block.threadId ?? block.id)
          }
          data-testid="inbox-input-open"
        >
          {formatRelativeTime(block.createdAt)}
        </Button>
      </div>
      {block.text ? (
        <Markdown className="mt-1 text-body-md text-foreground prose-p:my-0.5">
          {block.text}
        </Markdown>
      ) : null}
      {block.kind === "question" ? (
        <QuestionOptions
          block={block}
          answering={answer.isPending && answer.variables?.blockId === block.id}
          answersDisabled={disabledReason !== null || actionPending}
          canceling={setState.isPending}
          onAnswer={onAnswer}
          onCancel={onCancel}
        />
      ) : block.kind === "secret" ? (
        <SecretBlockBody
          block={block}
          disabled={disabledReason !== null || actionPending}
          canceling={setState.isPending}
          onDecline={onCancel}
        />
      ) : (
        <FormBlockBody
          block={block}
          submitting={
            submit.isPending && submit.variables?.blockId === block.id
          }
          disabled={disabledReason !== null || actionPending}
          canceling={setState.isPending}
          onSubmit={onSubmit}
          onCancel={onCancel}
        />
      )}
      {disabledReason ? (
        <div className="mt-1.5 text-label-sm text-muted-foreground">
          {disabledReason}
        </div>
      ) : null}
      {error || cancelError ? (
        <div
          role="alert"
          className="mt-1.5 text-label-sm text-danger"
          data-testid="inbox-input-error"
        >
          {error ?? cancelError}
        </div>
      ) : null}
    </BlockShell>
  );
}

/**
 * One review in the Inbox: who left it, where it stands, and how many of
 * its findings' comments the person has not seen. Opens the review: on
 * the launch card that shows it, when it is on one.
 */
function InboxReviewCard({
  review,
  authorName,
  onOpenBlock,
}: {
  review: InboxReview;
  authorName: string;
  onOpenBlock?: (blockId: string) => void;
}): JSX.Element {
  const findings = reviewFindings(review);
  const unread = findings.reduce(
    (sum, finding) => sum + (finding.unreadReplies ?? 0),
    0
  );
  const status = reviewStatus(findings);
  const standing = REVIEW_STATUS[status];
  return (
    <BlockShell
      level="ask"
      state={standing.state}
      className="mx-3 mb-2 flex flex-col gap-1 text-left hover:bg-surface-hover"
      data-testid="inbox-review"
      data-block-id={review.id}
      data-status={status}
    >
      <div className="flex items-center gap-2 text-label-sm text-muted-foreground">
        <InboxAuthor block={review} name={authorName} />
        <Button
          type="button"
          variant="ghost"
          size="inline"
          className="ml-auto text-label-sm hover:bg-transparent"
          aria-label={`Open review by ${authorName}`}
          onClick={(event) =>
            openOriginalMessage(
              event,
              onOpenBlock,
              review.threadId ?? review.id
            )
          }
        >
          <span className="shrink-0">
            {formatRelativeTime(review.createdAt)}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {unread > 0 ? (
              <CountBubble
                tone="info"
                count={unread}
                data-testid="inbox-review-unread"
                aria-label={`${unread} new ${unread === 1 ? "comment" : "comments"}`}
              />
            ) : null}
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        </Button>
      </div>
      <RowButton
        className="select-text flex-wrap gap-1.5 rounded-sm hover:bg-transparent"
        aria-label={`Open review summary by ${authorName}`}
        onClick={(event) =>
          openOriginalMessage(event, onOpenBlock, review.threadId ?? review.id)
        }
      >
        <Badge tone={standing.tone} data-testid="inbox-review-status">
          {standing.label}
        </Badge>
        <span className="ml-auto text-label-sm text-muted-foreground">
          {findingsSummary(review)}
        </span>
      </RowButton>
    </BlockShell>
  );
}

/** Progress and its author link. A reply's
 * own ID is a valid thread root; opening its parent would lose the checklist. */
function InboxChecklistCard({
  block,
  authorName,
  onOpenBlock,
}: {
  block: InboxChecklist;
  authorName: string;
  onOpenBlock?: (blockId: string) => void;
}): JSX.Element {
  const items = block.data.items;
  const done = items.filter(
    (item) => taskStatus(block, item.id) === "done"
  ).length;
  const current = items.find((item) => taskStatus(block, item.id) === "now");
  const next = items.find((item) => taskStatus(block, item.id) === "todo");
  const complete = items.length > 0 && done === items.length;
  const title = block.text.trim() || "Agent checklist";
  return (
    <div
      className="mx-3 mb-2 flex h-auto w-[calc(100%-1.5rem)] shrink-0 flex-col items-stretch justify-start gap-1 whitespace-normal font-normal rounded-md border border-border-subtle bg-card/veil px-3 py-2 text-left hover:bg-surface-hover"
      data-testid="inbox-checklist"
      data-block-id={block.id}
      data-complete={complete}
    >
      <div className="flex w-full items-center gap-2 text-label-sm text-muted-foreground">
        <InboxAuthor block={block} name={authorName} />
        <Button
          type="button"
          variant="ghost"
          size="inline"
          className="ml-auto shrink-0 text-label-sm hover:bg-transparent"
          onClick={(event) => openOriginalMessage(event, onOpenBlock, block.id)}
          aria-label={`Open ${title} by ${authorName}, ${done}/${items.length} done`}
        >
          <span className="shrink-0" data-testid="inbox-checklist-progress">
            {done}/{items.length} done
          </span>
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
      <RowButton
        className="select-text flex-col items-stretch gap-1 rounded-sm text-muted-foreground hover:bg-transparent"
        onClick={(event) => openOriginalMessage(event, onOpenBlock, block.id)}
        aria-label={`Open original checklist: ${title}`}
      >
        <span className="line-clamp-2 break-words text-body-md">{title}</span>
        <span
          className="line-clamp-2 break-words text-label-sm text-muted-foreground"
          data-testid="inbox-checklist-current"
        >
          {complete
            ? "Complete"
            : current
              ? `Now: ${current.text}`
              : next
                ? `Next: ${next.text}`
                : "No items yet"}
        </span>
      </RowButton>
    </div>
  );
}

export function InboxPanel({
  inbox,
  agentName,
  agentNameById,
  disabledReason,
  onOpenBlock,
}: InboxPanelProps): JSX.Element {
  const { rootId, inputs, links, reviews, checklists, agentNames } = inbox;
  const navigate = useNavigate();
  // A reviewer's review lives at the reviewer's home, archived or not; its
  // thread opens there, where its findings are.
  const openReview = (review: InboxReview) => (blockId: string) => {
    if (review.streamId === rootId) {
      onOpenBlock?.(blockId);
      return;
    }
    navigate({
      pathname: agentRoute(review.streamId),
      search: `?${new URLSearchParams({ [THREAD_PARAM]: blockId })}`,
    });
  };
  const checklistAuthorName = (block: InboxChecklist): string => {
    if (block.author.kind !== "agent") return "Agent";
    const liveName = agentNameById?.(block.author.agentId);
    return liveName && liveName !== "Agent"
      ? liveName
      : (agentNames[block.author.agentId] ?? "Agent");
  };
  const [cancelError, setCancelError] = useState<{
    blockId: string;
    message: string;
  } | null>(null);
  const empty =
    inputs.length === 0 &&
    links.length === 0 &&
    reviews.length === 0 &&
    checklists.length === 0;
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-3"
      data-testid="inbox"
      data-open-inputs={inputs.length}
    >
      {inbox.error ? (
        <LoadError
          thing="the Inbox"
          error={inbox.error}
          className="m-3"
          onRetry={() => inbox.retry?.()}
        />
      ) : inbox.isLoading && empty ? (
        <LoadingSkeleton
          label="Loading the stream…"
          className="w-auto p-3"
          rowClassName="h-16"
        />
      ) : empty && !inbox.reviewsError ? (
        <EmptyState
          data-testid="inbox-empty"
          icon={InboxIcon}
          title="Nothing waiting on you."
          description={`Questions and forms ${agentName ?? "the agent"} asks show up here until you answer them, along with its checklists and links.`}
        />
      ) : null}
      {inputs.length > 0 && rootId ? (
        <div data-testid="inbox-inputs">
          <InboxSectionTitle count={inputs.length}>Needs you</InboxSectionTitle>
          {inputs.map((block) => (
            <InboxInputCard
              key={block.id}
              block={block}
              authorName={
                block.author.kind === "agent"
                  ? (agentNameById?.(block.author.agentId) ?? agentName)
                  : agentName
              }
              rootId={rootId}
              disabledReason={disabledReason}
              cancelError={
                cancelError?.blockId === block.id ? cancelError.message : null
              }
              onCancelError={(message) =>
                setCancelError((previous) =>
                  message
                    ? { blockId: block.id, message }
                    : previous?.blockId === block.id
                      ? null
                      : previous
                )
              }
              onOpenBlock={onOpenBlock}
            />
          ))}
        </div>
      ) : null}
      {reviews.length > 0 && rootId ? (
        <div data-testid="inbox-reviews">
          <InboxSectionTitle
            count={
              reviews.filter(
                (review) => reviewStatus(reviewFindings(review)) !== "resolved"
              ).length
            }
          >
            Reviews
          </InboxSectionTitle>
          {reviews.map((review) => (
            <InboxReviewCard
              key={review.id}
              review={review}
              authorName={
                review.author.kind === "agent"
                  ? (agentNames[review.author.agentId] ??
                    agentNameById?.(review.author.agentId) ??
                    "Agent")
                  : "You"
              }
              onOpenBlock={openReview(review)}
            />
          ))}
        </div>
      ) : null}
      {inbox.reviewsError ? (
        <LoadError
          thing="reviews"
          error={inbox.reviewsError}
          className="mx-3 my-2"
          retrying={inbox.retryingReviews}
          onRetry={() => inbox.retryReviews?.()}
        />
      ) : inbox.hasOlderReviews ? (
        <div className="px-3 py-2">
          <Button
            size="sm"
            pending={inbox.loadingOlderReviews}
            onClick={inbox.loadOlderReviews}
          >
            Load older reviews
          </Button>
        </div>
      ) : null}
      {checklists.length > 0 ? (
        <div data-testid="inbox-checklists">
          <InboxSectionTitle count={checklists.length}>
            Agent progress
          </InboxSectionTitle>
          {checklists.map((block) => (
            <InboxChecklistCard
              key={block.id}
              block={block}
              authorName={checklistAuthorName(block)}
              onOpenBlock={onOpenBlock}
            />
          ))}
        </div>
      ) : null}
      {links.length > 0 ? (
        <div data-testid="inbox-links">
          <InboxSectionTitle>Resources</InboxSectionTitle>
          <div
            className="flex flex-col gap-1.5 px-3"
            data-testid="inbox-resource-list"
          >
            {links.map((link) => (
              <LinkAttachment
                key={`${link.blockId}:${link.previewId ?? link.url}`}
                href={link.url}
                title={link.title}
                resourceKind={link.kind}
                previewAgentId={link.previewAgentId}
                previewId={link.previewId}
                fullWidth
                icon={
                  link.pr ? (
                    <GitPullRequest className="h-3.5 w-3.5" />
                  ) : undefined
                }
                testId="inbox-link"
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
