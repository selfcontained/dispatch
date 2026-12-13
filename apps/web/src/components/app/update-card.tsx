import { ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";

import { ActionBar, ActionButton } from "@/components/ui/action-feedback";
import type { ButtonProps } from "@/components/ui/button";
import { Panel } from "@/components/ui/card";
import { CommandBlock } from "@/components/ui/command-block";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { LogStream } from "@/components/ui/log-stream";
import { cn } from "@/lib/utils";

export type UpdateCardState = {
  /** Which state this is; a change slides the new one in. */
  key: string;
  title: string;
  line: string;
  /** A failure's full message, shown whole, wrapped and copyable; replaces a line that repeats it. */
  error?: string | null;
  tone?: "neutral" | "info" | "success" | "danger";
  /** Work under way, with a percent when the server reports one. */
  bar?: { percent?: number | null } | null;
  /** The one action; null holds its place. */
  button: {
    label: string;
    onClick?: () => void;
    pending?: boolean;
    disabled?: boolean;
    variant?: ButtonProps["variant"];
    testId?: string;
  } | null;
};

const TONE = {
  neutral: "text-muted-foreground",
  info: "text-info-ink",
  success: "text-success-ink",
  danger: "text-danger",
};

/**
 * An update, start to finish, in one card of one height: each state replaces
 * the last in place. Only opening "Details" (the raw log) makes it taller.
 */
export function UpdateCard({
  state,
  buttonLabels,
  extra,
  corner,
  log,
}: {
  state: UpdateCardState;
  /** Every label the button takes, so it keeps one width. */
  buttonLabels: string[];
  /** Quiet controls beside the button, such as "What's new". */
  extra?: ReactNode;
  /** An icon control at the top right, clear of the action row on a phone. */
  corner?: ReactNode;
  log?: string[];
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const hasLog = Boolean(log?.length);
  const failed = state.tone === "danger";
  // The error box replaces a line that only repeated it.
  const showLine = !state.error || state.line !== state.error;
  // A ref callback, new each render, so the log follows as it grows.
  const pin = (element: HTMLDivElement | null) => {
    if (element) element.scrollTop = element.scrollHeight;
  };
  return (
    <Panel
      className="relative overflow-hidden"
      data-testid="update-card"
      data-update-state={state.key}
    >
      <Collapsible open={open && hasLog} onOpenChange={setOpen}>
        {corner && (
          <div className="absolute right-2 top-2 z-sticky">{corner}</div>
        )}
        <div role={failed ? "alert" : "status"}>
          <div
            className={cn(
              "relative overflow-hidden",
              showLine ? "h-11" : "h-6",
              Boolean(corner) && "mr-10"
            )}
          >
            <div className="w-full" data-testid="update-heading">
              <div className="h-6 truncate text-body-md font-medium text-foreground">
                {state.title}
              </div>
              {showLine && (
                <div
                  className={cn(
                    "flex h-5 min-w-0 gap-2 text-body-sm tabular-nums",
                    TONE[state.tone ?? "neutral"]
                  )}
                >
                  <span className="min-w-0 flex-1 truncate" title={state.line}>
                    {state.line}
                  </span>
                  <span
                    className="w-10 shrink-0 text-right tabular-nums"
                    data-testid="update-percent"
                  >
                    {state.bar?.percent != null
                      ? `${Math.round(state.bar.percent)}%`
                      : ""}
                  </span>
                </div>
              )}
            </div>
          </div>
          {state.error && (
            <CommandBlock
              text={state.error}
              label="Copy error"
              // Clear of the corner control's 44px tap target on touch.
              className={cn("mt-2", Boolean(corner) && "pointer-coarse:mt-4")}
              textClassName="text-danger"
              testId="update-error"
            />
          )}
        </div>
        <div className="mt-3 flex h-8 min-w-0 items-center gap-3 pointer-coarse:h-11">
          {!state.button && state.bar ? (
            <div className="min-w-0 flex-1" data-testid="update-bar-slot">
              <ActionBar
                placement="inline"
                state={
                  state.bar
                    ? {
                        phase: "progress",
                        label: state.title,
                        percent: state.bar.percent,
                      }
                    : { phase: "idle" }
                }
                label={state.title}
              />
            </div>
          ) : (
            <ActionButton
              label={state.button?.label ?? null}
              labels={buttonLabels}
              variant={state.button?.variant ?? "primary"}
              pending={state.button?.pending}
              disabled={state.button?.disabled}
              onClick={state.button?.onClick}
              data-testid={state.button?.testId}
            />
          )}
          {state.button && state.bar && (
            <div className="min-w-0 flex-1" data-testid="update-bar-slot">
              <ActionBar
                placement="inline"
                state={
                  state.bar
                    ? {
                        phase: "progress",
                        label: state.title,
                        percent: state.bar.percent,
                      }
                    : { phase: "idle" }
                }
                label={state.title}
              />
            </div>
          )}
          {extra}
          {log !== undefined && (
            <CollapsibleTrigger
              className={cn(
                "group ml-auto flex shrink-0 items-center gap-1 rounded-sm text-body-sm text-muted-foreground hover:text-foreground focus-ring",
                !hasLog && "invisible"
              )}
              disabled={!hasLog}
            >
              <ChevronRight
                className="size-3.5 transition-transform group-data-[state=open]:rotate-90"
                aria-hidden="true"
              />
              Details
            </CollapsibleTrigger>
          )}
        </div>
        <CollapsibleContent className="pt-3">
          <LogStream viewportRef={pin} className="h-40 flex-none p-3">
            {log?.map((line, index) => (
              <div key={index} className="break-words">
                {line || " "}
              </div>
            ))}
          </LogStream>
        </CollapsibleContent>
      </Collapsible>
    </Panel>
  );
}
