import type { StreamEntry } from "@dispatch/shared";
import { ChevronRight, Clock, X } from "lucide-react";
import { RowButton } from "@/components/ui/row-button";
import { TurnGlyph } from "./activity-block";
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
  const turn = entry.block.turn;
  const trace = turn && !turn.settled ? turnTrace(turn) : null;
  const label = backgroundLabel(entry);
  const Icon = open ? X : ChevronRight;
  return (
    <>
      <RowButton
        aria-expanded={open}
        aria-label={open ? "Close background turn" : "Inspect background turn"}
        onClick={onToggle}
        className="min-w-0 rounded-none rounded-t-lg px-3 py-2 text-body-sm"
      >
        <span
          className="flex w-3 shrink-0 items-center justify-center leading-none"
          aria-hidden="true"
        >
          {trace ? (
            <TurnGlyph
              summary={{ done: false, failed: false, interrupted: false }}
            />
          ) : (
            <Clock className="size-3 text-muted-foreground" />
          )}
        </span>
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
      <div className="mx-2 border-b border-border-subtle" />
    </>
  );
}
