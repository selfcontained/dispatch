import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence } from "framer-motion";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  MessagesSquare,
  TriangleAlert,
  X,
} from "lucide-react";
import { useJumpToTurn } from "@/hooks/use-block-jump";
import { useDrawerRoute } from "@/hooks/use-drawer-route";
import { IconButton } from "@/components/ui/icon-button";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row-button";
import { TurnStepList } from "./activity-block";
import { progressSummary, useActivitySum } from "./activity-summary";
import { turnAnswerText } from "./answer-text";
import { ComposerDefrag } from "./composer-defrag";
import { ComposerReader } from "./composer-reader";
import { useActivityForAgent, type Panel } from "./composer-activity-context";
import { keepDraftFocus } from "./live-activity";
import { runningTurnVerb } from "./registry";
import { ResultText } from "./result-turn";
import { LiveDuration } from "./step-row";

type Activity = NonNullable<ReturnType<typeof useActivityForAgent>>;

export function ComposerActivity({
  agentId,
  threadId = null,
}: {
  agentId: string;
  threadId?: string | null;
}) {
  const activity = useActivityForAgent(agentId);
  return activity ? (
    <Strip key={activity.block.id} activity={activity} threadId={threadId} />
  ) : null;
}

const row =
  "min-h-7 min-w-0 px-0.5 text-muted-foreground max-md:min-h-9 pointer-coarse:min-h-9";
function Strip({
  activity,
  threadId,
}: {
  activity: Activity;
  threadId: string | null;
}) {
  const { block, trace, agentId, location, change, dismiss, positions } =
    activity;
  const { turn } = block;
  const { openThread, closeAll } = useDrawerRoute();
  const jump = useJumpToTurn();
  const panel = activity.target === threadId ? activity.panel : null;
  const tools = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const disclosures = useState<Record<string, boolean>>({});
  const close = useCallback(() => {
    if (
      !(
        document.activeElement instanceof HTMLElement &&
        document.activeElement.isContentEditable
      )
    )
      (panel === "tools" ? tools : more).current?.focus({
        preventScroll: true,
      });
    change(null, threadId);
  }, [panel, change, threadId]);
  useEffect(() => {
    if (!panel) return;
    const escape = (event: KeyboardEvent) => {
      // A fast drawer reversal can leave focus in the other editor. The
      // reader is shared, so either composer can close it before the drawer
      // takes Escape. A suggestion list or an overlay still gets it first.
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing)
        return;
      const target = event.target;
      if (
        !(target instanceof Element) ||
        (target !== document.body && !target.closest(".chat-composer")) ||
        target.closest('[data-chat-composer][aria-expanded="true"]')
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [panel, close]);
  const toggle = (next: Panel) =>
    change(next === panel ? null : next, threadId);
  const outside = !!location.streamId && location.streamId !== agentId;
  const atSource = !outside && threadId === location.threadId;
  const origin = outside ? "Source" : location.threadId ? "Thread" : "Home";
  function go() {
    change(null, threadId);
    if (turn.settled) dismiss();
    if (turn.settled || outside) jump(agentId, location);
    else if (location.threadId) openThread(location.threadId);
    else closeAll();
  }
  const failed = !!turn.error || trace.finalResult === "error";
  const interrupted = turn.interrupted || trace.finalResult === "interrupted";
  const output = turnAnswerText(block, turn);
  const label = block.kind === "text" ? block.data?.backgroundTurn : undefined;
  const verb = runningTurnVerb(trace.steps, undefined, trace.lastProgressAt);
  const latest =
    !label && progressSummary(output, turn.result?.streaming === true);
  const summary = useActivitySum(trace.steps);
  if (turn.settled && !panel && atSource) return null;
  return (
    <div
      data-testid="composer-activity"
      data-composer-activity=""
      data-turn-id={block.id}
      className="relative flex min-h-0 flex-col justify-end [&>:not([data-composer-reader])]:shrink-0 rounded-t-[calc(theme(borderRadius.lg)-1px)] border-b border-border-subtle bg-card px-2 pb-1 pt-2 font-terminal text-body-sm md:px-3 md:pb-1.5"
      onClickCapture={(event) => {
        // A button embedded in streamed markdown must never send a draft.
        if ((event.target as Element).closest("button")?.type === "submit")
          event.preventDefault();
      }}
      onMouseDownCapture={(event) => {
        if (
          (event.target as Element).closest("button") &&
          event.currentTarget.closest("form")?.contains(document.activeElement)
        )
          keepDraftFocus(event);
      }}
    >
      <AnimatePresence>
        {panel && (
          <ComposerReader panel={panel} positions={positions} close={close}>
            {panel === "tools" ? (
              <>
                {summary && (
                  <div className="mb-2 text-label-sm text-muted-foreground">
                    {summary}
                  </div>
                )}
                {!trace.steps.length && (
                  <div className="text-body-sm text-muted-foreground">
                    {turn.settled
                      ? "No steps recorded"
                      : "No commands or tools yet"}
                  </div>
                )}
                <TurnStepList
                  rootId={block.streamId}
                  blockId={block.id}
                  trace={trace}
                  detailsOmitted={turn.settled && !!turn.trace.detailsOmitted}
                  disclosures={disclosures}
                />
              </>
            ) : (
              <ResultText content={output} streaming={!turn.settled} />
            )}
          </ComposerReader>
        )}
      </AnimatePresence>
      {turn.settled ? (
        <div className="flex min-h-7 items-center gap-2" role="status">
          {failed || interrupted ? (
            <TriangleAlert className="size-icon-md text-danger" />
          ) : (
            <Check className="size-icon-md text-status-working" />
          )}
          <span className="mr-auto">
            {failed
              ? "Turn failed"
              : interrupted
                ? "Interrupted"
                : output
                  ? "Reply ready"
                  : "Turn finished"}
          </span>
          <Button
            type="button"
            size="inline"
            variant="link"
            className="text-primary no-underline"
            onClick={go}
          >
            {atSource ? "Show result" : "View " + origin.toLowerCase()}
            <ArrowUpRight />
          </Button>
          {!panel && (
            <IconButton size="icon-xs" label="Dismiss" onClick={dismiss}>
              <X />
            </IconButton>
          )}
        </div>
      ) : (
        <div className="relative">
          <ComposerDefrag
            seed={block.id}
            trace={trace}
            textLength={output.length}
          />
          <div className="flex items-center gap-2">
            {!atSource && (
              <Button
                type="button"
                variant="link"
                size="inline"
                className="text-primary no-underline"
                onClick={go}
                aria-label={"Open " + origin}
              >
                <MessagesSquare />
                {origin}
              </Button>
            )}
            <RowButton
              ref={tools}
              dense
              className={row + " flex-1"}
              onClick={() => toggle("tools")}
              aria-expanded={panel === "tools"}
              aria-label={"Activity · " + (label ? label + " · " : "") + verb}
            >
              <span className="min-w-0 flex-1 truncate">
                {label && <span>{label} · </span>}
                <span className="text-status-working">{verb}</span>
              </span>
              <LiveDuration startedAt={trace.startedAt} />
              {panel === "tools" ? (
                <ChevronDown className="size-icon-sm" />
              ) : (
                <ChevronRight className="size-icon-sm" />
              )}
            </RowButton>
          </div>
          {(output || panel === "text") && (
            <RowButton
              ref={more}
              dense
              className={row + " text-label-sm"}
              aria-expanded={panel === "text"}
              onClick={() => toggle("text")}
              aria-label={panel === "text" ? "Less" : "More"}
            >
              {panel !== "text" && (
                <>
                  <span className="border-r border-border pr-2">Latest</span>
                  <span className="truncate">
                    {latest || "Progress output"}
                  </span>
                </>
              )}
              <span className="ml-auto flex shrink-0 items-center gap-1 text-primary">
                {panel === "text" ? (
                  <>
                    Less <ChevronDown className="size-icon-sm" />
                  </>
                ) : (
                  <>
                    More <ChevronUp className="size-icon-sm" />
                  </>
                )}
              </span>
            </RowButton>
          )}
        </div>
      )}
      {!turn.settled && (
        // Anchored to the strip, the composer frame's first child, and pulled
        // out by the frame's 1px border so the sweep runs on that border,
        // clipped to its rounded corners, above the reader when it is open.
        <div
          aria-hidden
          className="pointer-events-none absolute -inset-x-px -top-px h-3 overflow-hidden rounded-t-lg"
        >
          <div className="dispatch-activity-sweep relative" />
        </div>
      )}
    </div>
  );
}
