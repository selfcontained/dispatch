import { useEffect, useId, useMemo, useState } from "react";
import type { StreamEntry } from "@dispatch/shared";
import { ChevronDown, ChevronLeft, ChevronRight, ArrowUp } from "lucide-react";
import { useAtomValue } from "jotai";
import { streamTextSizeAtom } from "@/lib/store";
import { Button } from "@/components/ui/button";
import { AutoHeight } from "./turn/auto-height";
import { glassOverlay } from "@/lib/glass";
import { Markdown } from "@/components/ui/markdown";
import { IconButton } from "@/components/ui/icon-button";
import { Spinner } from "@/components/ui/spinner";
import { AttachmentList } from "./chat-attachment-views";
import type { FeedContext } from "./chat-entries";
import { cn } from "@/lib/utils";

/** Keeps the reader’s requests available across agent and child-agent activity. */
export function RequestContext({
  entries,
  attachmentContext,
  onJump,
  hasOlder,
  loading,
  error,
  loadOlder,
}: {
  entries: StreamEntry[];
  attachmentContext: Pick<FeedContext, "agentId" | "agentName" | "onOpenFile">;
  onJump: (id: string) => void;
  hasOlder: boolean;
  loading: boolean;
  error: Error | null;
  loadOlder: () => void;
}): JSX.Element | null {
  const textSize = useAtomValue(streamTextSizeAtom);
  const requests = useMemo(
    () =>
      entries
        .map((entry) => entry.block)
        .filter(
          (block) =>
            block.author.kind === "user" &&
            !block.threadId &&
            // Slack-linked teammates' posts aren't the owner's requests.
            ((block.kind === "text" && !block.data?.external) ||
              // Launch cards are user-authored even when an agent launched
              // the child; only a person's own launches are their requests.
              (block.kind === "launch" && !block.launchedByAgentId)) &&
            (block.text.trim() || block.attachments.length > 0)
        ),
    [entries]
  );
  const detailId = useId();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [seekingLatest, setSeekingLatest] = useState(false);
  const [seekingBefore, setSeekingBefore] = useState<string | null>(null);
  const found = requests.findIndex((block) => block.id === selectedId);
  const index = found < 0 ? requests.length - 1 : found;
  const request = requests[index];
  // Follow the latest user message until the reader explicitly browses backward.
  // Fetch through agent-only pages without making them scroll the conversation.
  useEffect(() => {
    if (loading || error) return;
    if (seekingBefore) {
      const boundary = requests.findIndex(
        (block) => block.id === seekingBefore
      );
      if (boundary > 0) {
        setSelectedId(requests[boundary - 1]!.id);
        setSeekingBefore(null);
        return;
      }
      if (!hasOlder) {
        setSeekingBefore(null);
        return;
      }
      loadOlder();
    } else if (seekingLatest) {
      if (requests.length || !hasOlder) setSeekingLatest(false);
      else loadOlder();
    }
  }, [
    requests,
    seekingBefore,
    seekingLatest,
    hasOlder,
    loading,
    error,
    loadOlder,
  ]);

  if (!request) {
    if (!hasOlder) return null;
    return (
      <div className="pointer-events-auto w-fit bg-background px-3 py-1 sm:px-4">
        <Button
          variant="ghost"
          size="xs"
          disabled={loading || (seekingLatest && !error)}
          onClick={() => {
            setSeekingLatest(true);
            if (error) loadOlder();
          }}
        >
          {seekingLatest && !error ? (
            <>
              <Spinner />
              Finding your last message…
            </>
          ) : error ? (
            "Retry finding your last message"
          ) : (
            "Find your last message"
          )}
        </Button>
      </div>
    );
  }
  const requestText = request.text.trim() || "Attached files";
  const busy = seekingBefore !== null && !error;
  function previous() {
    if (index > 0) setSelectedId(requests[index - 1]!.id);
    else {
      setSelectedId(request!.id);
      setSeekingBefore(request!.id);
      if (error) loadOlder();
    }
  }
  return (
    <AutoHeight
      data-testid="request-context"
      data-stream-text-size={textSize}
      className={cn(
        glassOverlay,
        "pointer-events-auto shrink-0 rounded-b-lg border-t-0",
        // Enlarged letters behind the pinned request remain legible through the blur.
        textSize > 14 ? "bg-popover" : "bg-popover/line backdrop-blur-md",
        open && "shadow-elev-sticky"
      )}
    >
      <div
        className={cn(
          "px-3 py-1 sm:px-4",
          !open &&
            "grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-1 sm:grid-cols-[auto_minmax(0,1fr)_auto_auto]"
        )}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !open) return;
          event.preventDefault();
          setOpen(false);
        }}
      >
        <div
          className={cn(
            open
              ? "-mx-3 flex items-center gap-1 border-b border-edge-subtle px-3 sm:-mx-4 sm:px-4"
              : "contents"
          )}
        >
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="request-context-open"
            aria-expanded={open}
            aria-controls={detailId}
            onClick={() => setOpen(!open)}
            className="col-start-1 row-start-1 -ml-2 min-w-0 flex-1 justify-start text-foreground/soft"
          >
            <span className="shrink-0 whitespace-nowrap">
              {index === requests.length - 1
                ? "Your last message"
                : "Earlier message"}
            </span>
            <ChevronDown
              className={cn(
                "text-muted-foreground transition-transform motion-reduce:transition-none",
                open && "rotate-180"
              )}
            />
          </Button>
          <IconButton
            size="icon-sm"
            className="col-start-2 row-start-1 shrink-0 sm:col-start-3"
            label="Previous message"
            disabled={busy || (index === 0 && !hasOlder)}
            onClick={previous}
          >
            {busy ? (
              <Spinner label="Loading earlier messages" />
            ) : (
              <ChevronLeft />
            )}
          </IconButton>
          <IconButton
            size="icon-sm"
            className="col-start-3 row-start-1 shrink-0 sm:col-start-4"
            label="Next message"
            disabled={busy || index === requests.length - 1}
            onClick={() =>
              setSelectedId(
                index + 1 === requests.length - 1
                  ? null
                  : requests[index + 1]!.id
              )
            }
          >
            <ChevronRight />
          </IconButton>
        </div>
        <div
          key={request.id}
          id={detailId}
          data-testid="request-context-text"
          style={
            open
              ? {
                  maskImage:
                    "linear-gradient(to bottom, transparent, black 12px, black calc(100% - 12px), transparent)",
                }
              : undefined
          }
          className={cn(
            "min-w-0 transform-gpu pb-1 text-body-sm leading-5 text-muted-foreground",
            open
              ? "max-h-[min(40vh,20rem)] overflow-y-auto overscroll-contain break-words"
              : "col-span-3 col-start-1 row-start-2 truncate sm:col-span-1 sm:col-start-2 sm:row-start-1 sm:pb-0"
          )}
        >
          {open ? (
            <div className="py-3">
              {request.text.trim() && (
                <Markdown
                  density="compact"
                  className="prose-p:whitespace-pre-line prose-li:whitespace-pre-line"
                >
                  {request.text}
                </Markdown>
              )}
              <AttachmentList block={request} ctx={attachmentContext} />
            </div>
          ) : (
            requestText.replace(/\s+/g, " ")
          )}
        </div>
        {open && (
          <div
            data-testid="request-context-detail"
            className="-mx-3 border-t border-edge-subtle px-3 pb-1 pt-1 sm:-mx-4 sm:px-4"
          >
            <div className="mt-1 flex items-center justify-between gap-3">
              <time className="text-label-sm text-muted-foreground">
                {new Date(request.createdAt).toLocaleString([], {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                })}
              </time>
              <Button
                variant="ghost"
                size="xs"
                className="-mr-2"
                onClick={() => onJump(request.id)}
              >
                <ArrowUp aria-hidden="true" />
                Jump to message
              </Button>
            </div>
          </div>
        )}
        {error && seekingBefore && (
          <p
            role="status"
            className="col-span-full pb-2 text-body-sm text-muted-foreground"
          >
            Couldn’t load earlier messages. Try again.
          </p>
        )}
      </div>
    </AutoHeight>
  );
}
