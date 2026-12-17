import type { StreamEntry } from "@dispatch/shared";
import { motion, useIsPresent, useReducedMotion } from "framer-motion";
import { ChevronRight, Clock, X } from "lucide-react";
import { RowButton } from "@/components/ui/row-button";
import { keepDraftFocus } from "./live-activity";
import { MiniDefrag } from "./mini-defrag";
import { arrive, DURATION } from "./motion";
import { runningTurnVerb } from "./registry";
import { turnTrace } from "./trace";
import { LiveDuration } from "./step-row";
import { backgroundLabel } from "./visible-feed";

export function BackgroundActivity({
  entry,
  open,
  onToggle,
}: {
  entry: StreamEntry;
  open: boolean;
  onToggle: () => void;
}) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const turn = entry.block.turn;
  const trace = turn && !turn.settled ? turnTrace(turn) : null;
  const label = backgroundLabel(entry);
  const Icon = open ? X : ChevronRight;
  // Let a queued turn take over the same row before it shrinks. Closing
  // an inspection by hand should start the transition immediately.
  const delay = !open && !reduced ? DURATION.fast : 0;
  const transition = reduced ? { duration: 0 } : arrive();
  return (
    <motion.div
      initial={reduced ? false : { height: 0, opacity: 0 }}
      animate={{ height: "auto", opacity: 1 }}
      exit={{ height: 0, opacity: 0, transition: { ...transition, delay } }}
      transition={transition}
      className={`relative flex flex-col justify-end overflow-hidden rounded-t-lg ${trace ? "dispatch-activity-sweep" : ""}`}
      aria-hidden={!present}
    >
      <RowButton
        data-background-activity=""
        disabled={!present}
        aria-expanded={open}
        aria-label={open ? "Close background turn" : "Inspect background turn"}
        onMouseDown={keepDraftFocus}
        onClick={onToggle}
        className="min-w-0 shrink-0 rounded-none rounded-t-lg border-b border-border-subtle px-3 py-2 text-body-sm disabled:opacity-100"
      >
        {trace ? (
          <MiniDefrag
            key={entry.block.id}
            seed={entry.block.id}
            trace={trace}
            textLength={turn?.result?.text.length ?? 0}
          />
        ) : (
          <Clock
            className="size-3 shrink-0 text-muted-foreground"
            aria-hidden
          />
        )}
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">{label}</span>
          <span className="text-muted-foreground">
            {" "}
            ·{" "}
            {trace
              ? runningTurnVerb(trace.steps, undefined, trace.lastProgressAt)
              : "Close activity"}
          </span>
        </span>
        {trace && <LiveDuration startedAt={trace.startedAt} />}
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </RowButton>
    </motion.div>
  );
}
