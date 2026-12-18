import {
  useCallback,
  useId,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronUp,
} from "lucide-react";
import { motion } from "framer-motion";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row-button";
import { cn } from "@/lib/utils";
import { useChatRowState } from "../chat-row-state";
import { formatStepDuration } from "./format";
import { StepList } from "./activity-block";
import { useActivitySum } from "./activity-summary";
import type { Trace } from "./contracts";
import { runningTurnVerb } from "./registry";
import { ResponsePlaceholder } from "./response-placeholder";
import { arrive } from "./motion";
import { useLatestRow, useReadingPosition } from "./use-activity-motion";
import { LiveDuration } from "./step-row";

export function keepDraftFocus(event: MouseEvent) {
  if (
    document.activeElement instanceof HTMLElement &&
    document.activeElement.isContentEditable
  )
    event.preventDefault();
}

export function LiveActivity({
  seed,
  trace,
  textLength,
  latest,
  reading,
  outcome,
  onRead,
  children,
}: {
  seed: string;
  trace: Trace;
  textLength: number;
  latest?: string;
  reading: boolean;
  outcome?: "Failed" | "Interrupted" | "Done";
  onRead: (read: boolean) => void;
  children: ReactNode;
}) {
  const [tools, setTools] = useChatRowState<boolean>("activity-open", false);
  const panel = tools ? "tools" : reading ? "text" : null;
  const [closing, setClosing] = useState(false);
  const close = useCallback(() => {
    setClosing(false);
    setTools(false);
    onRead(false);
  }, [setTools, onRead]);
  const { dock, end, reveal, remember, back, canScroll, jump, reduced } =
    useReadingPosition(panel, closing, close);
  const visible = textLength > 0 || reading;
  const latestRow = useLatestRow(visible, reduced);
  const expanded = reading && (!closing || !!outcome);
  const inspecting = tools && !closing;
  const summary = useActivitySum(trace.steps);
  const verb =
    outcome ?? runningTurnVerb(trace.steps, undefined, trace.lastProgressAt);
  const id = useId();
  const toolButton = useRef<HTMLButtonElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const held = useRef<string>();
  if (latest) held.current = latest;
  const sentence = held.current;
  const hasEarlier = sentence && textLength > sentence.length + 1;
  function change(next: typeof panel) {
    if (!next && closing) return;
    remember();
    setClosing(!next);
    if (!next) return;
    setTools(next === "tools");
    onRead(next === "text");
  }
  return (
    <div
      data-testid="harness-activity-fold"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && panel) {
          event.preventDefault();
          (tools ? toolButton : moreButton).current?.focus({
            preventScroll: true,
          });
          change(null);
        }
      }}
    >
      <div
        data-testid="harness-activity"
        data-open={inspecting}
        data-live-reader={panel ?? undefined}
      >
        {panel && (
          <div
            ref={reveal}
            id={id}
            className={cn(
              "flex max-h-[min(40dvh,28rem)] min-w-0 max-w-[52rem] flex-col overflow-y-auto",
              canScroll && "overscroll-y-contain"
            )}
            role="region"
            aria-label={tools ? "Activity steps" : "Progress output"}
            tabIndex={0}
          >
            <div className="min-w-0 shrink-0 pt-1">
              {tools ? (
                <>
                  {summary && (
                    <div
                      className="mb-2 text-label-sm text-muted-foreground"
                      data-testid="chat-response-activity-counts"
                    >
                      {summary}
                    </div>
                  )}
                  <StepList trace={trace} freshness />
                </>
              ) : (
                children
              )}
            </div>
          </div>
        )}
        <div ref={dock} className={cn("pt-2.5", panel && "dispatch-live-dock")}>
          <ResponsePlaceholder
            seed={seed}
            outcome={outcome}
            steps={trace.steps}
            textLength={textLength}
            lastProgressAt={trace.lastProgressAt}
            turnStartedAt={trace.startedAt}
          >
            <RowButton
              dense
              ref={toolButton}
              onMouseDown={keepDraftFocus}
              onClick={() => change(inspecting || outcome ? null : "tools")}
              className="mt-1 min-h-6 min-w-0 gap-2 text-body-sm text-muted-foreground"
              data-testid="harness-activity-summary"
              aria-expanded={outcome ? undefined : inspecting}
              aria-controls={inspecting ? id : undefined}
              title={verb}
              aria-label={
                outcome
                  ? outcome + ", close progress"
                  : verb +
                    ", " +
                    (inspecting ? "collapse" : "expand") +
                    " activity"
              }
            >
              <span
                key={verb}
                className={cn(
                  "min-w-0 flex-1 truncate animate-activity-label motion-reduce:animate-none",
                  !outcome
                    ? "text-status-working"
                    : outcome === "Failed"
                      ? "text-status-blocked"
                      : "text-muted-foreground"
                )}
              >
                {verb}
              </span>
              {outcome ? (
                trace.endedAt != null &&
                formatStepDuration(trace.endedAt - trace.startedAt)
              ) : (
                <LiveDuration startedAt={trace.startedAt} />
              )}
              {outcome ? null : inspecting ? (
                <ChevronDown aria-hidden className="size-3.5 shrink-0" />
              ) : (
                <ChevronRight aria-hidden className="size-3.5 shrink-0" />
              )}
            </RowButton>
            {visible && (
              <div
                ref={latestRow}
                className="flex min-w-0 items-center gap-2 overflow-clip text-label-sm text-muted-foreground"
                data-testid="harness-activity-explainer"
              >
                {expanded && canScroll ? (
                  <Button
                    variant="link"
                    size="inline"
                    className="shrink-0 no-underline hover:underline animate-activity-label motion-reduce:animate-none"
                    onMouseDown={keepDraftFocus}
                    onClick={jump}
                  >
                    {back ? (
                      <ArrowDown className="size-3.5" aria-hidden />
                    ) : (
                      <ArrowUp className="size-3.5" aria-hidden />
                    )}
                    {back ? (outcome ? "Result" : "Latest") : "Start"}
                  </Button>
                ) : null}
                {!expanded && sentence && (
                  <span className="flex min-w-0 flex-1 items-center">
                    {hasEarlier && (
                      <motion.span
                        initial={reduced ? false : { width: 0, opacity: 0 }}
                        animate={{ width: "auto", opacity: 1 }}
                        transition={reduced ? { duration: 0 } : arrive()}
                        className="shrink-0 overflow-clip whitespace-nowrap text-label-xs"
                      >
                        <span className="mr-2 block w-max border-r border-border pr-2">
                          Latest
                        </span>
                      </motion.span>
                    )}
                    <span
                      key={sentence}
                      className="min-w-0 flex-1 truncate text-body-sm text-foreground/soft animate-activity-label motion-reduce:animate-none"
                      title={sentence}
                    >
                      {sentence}
                    </span>
                  </span>
                )}
                <Button
                  variant="link"
                  size="inline"
                  ref={moreButton}
                  onMouseDown={keepDraftFocus}
                  onClick={() => change(expanded ? null : "text")}
                  aria-expanded={expanded}
                  aria-controls={expanded ? id : undefined}
                  aria-label={expanded ? "Show less" : "Show more progress"}
                  data-testid={
                    expanded
                      ? "chat-response-hide-progress"
                      : "chat-response-show-progress"
                  }
                  className="ml-auto shrink-0 text-primary no-underline hover:underline"
                >
                  <span className="inline-flex shrink-0 items-center gap-1 text-primary">
                    {expanded ? "Less" : "More"}
                    <ChevronUp
                      aria-hidden
                      className={cn(
                        "size-3 transition-transform motion-reduce:transition-none",
                        expanded && "rotate-180"
                      )}
                    />
                  </span>
                </Button>
              </div>
            )}
          </ResponsePlaceholder>
        </div>
        <div ref={end} />
      </div>
    </div>
  );
}
