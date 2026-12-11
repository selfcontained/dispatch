import * as React from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { Link, useLocation, useNavigate, type To } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import { panelFrame } from "@/components/ui/card";
import { cn } from "@/lib/utils";
/** History state a page carries when its parent opened it. */
export const OPENED_FROM_PARENT = { openedFromParent: true } as const;

/**
 * Back up to the parent page. Opened from it, Back pops history (with the
 * same view transition) so browser Back doesn't reopen the page just left;
 * reached directly (a link or reload), it replaces this entry instead.
 */
export function BackLink({
  to,
  children,
}: {
  to: To;
  children: React.ReactNode;
}): JSX.Element {
  const navigate = useNavigate();
  const location = useLocation();
  const fromParent = Boolean(
    (location.state as { openedFromParent?: boolean } | null)?.openedFromParent
  );
  return (
    <Button asChild size="sm" variant="ghost" className="-ml-2">
      <Link
        to={to}
        viewTransition
        replace
        onClick={(event) => {
          if (
            !fromParent ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          const back = () => Promise.resolve(navigate(-1));
          if (!document.startViewTransition) return void back();
          document.startViewTransition(async () => {
            await back();
            // Let the parent page commit before the new state is captured.
            await new Promise((resolve) => requestAnimationFrame(resolve));
          });
        }}
      >
        <ArrowLeft aria-hidden="true" />
        {children}
      </Link>
    </Button>
  );
}

/**
 * A view-transition-name shared by an element on two pages (a list row and
 * the detail page it opens), so the browser morphs one into the other.
 */
export function sharedName(kind: string, id: string): React.CSSProperties {
  return { viewTransitionName: `${kind}-${id.replace(/[^\w-]/g, "_")}` };
}

/** The runner's quiet labels, in the order they read: built in, then default. */
export function runnerLabels(runner: {
  builtIn: boolean;
  isDefault: boolean;
}): string[] {
  return [
    runner.builtIn ? "Built in" : "",
    runner.isDefault ? "Default" : "",
  ].filter((label) => label !== "");
}

/** Display only: what kind of runner this is never changes what it does. */
export function RunnerLabels({
  runner,
}: {
  runner: { id: string; builtIn: boolean; isDefault: boolean };
}): JSX.Element | null {
  const labels = runnerLabels(runner);
  if (labels.length === 0) return null;
  return (
    <>
      {labels.map((label) => (
        <Badge
          key={label}
          size="sm"
          tone="neutral"
          data-testid={`runner-label-${runner.id}-${label === "Default" ? "default" : "built-in"}`}
        >
          {label}
        </Badge>
      ))}
    </>
  );
}

export type Tone = "danger" | "warning" | "info" | "success" | "neutral";

export const TONE_TEXT: Record<Tone, string> = {
  danger: "text-danger",
  warning: "text-warning-ink",
  info: "text-info-ink",
  success: "text-success-ink",
  neutral: "text-muted-foreground",
};

/** Rows that belong together: one flat frame, hairlines between. */
export function RowList({
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): JSX.Element {
  return (
    <div
      className={cn(panelFrame, "divide-y divide-border-subtle", className)}
      {...props}
    >
      {children}
    </div>
  );
}

/**
 * A row: what it is on the left, its one action on the right. With `to`,
 * the whole row opens it (a stretched link) and the action still works.
 */
export function Row({
  icon,
  title,
  meta,
  metaTone = "neutral",
  trailing,
  keepTrailingInline = false,
  bar,
  to,
  label,
  linkId,
  linkTestId,
  viewTransition = false,
  children,
  className,
  ...props
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  meta?: React.ReactNode;
  metaTone?: Tone;
  trailing?: React.ReactNode;
  /** Keep trailing content inline at the right edge instead of wrapping below. */
  keepTrailingInline?: boolean;
  /** An edge progress bar; positioned absolutely, so it takes no space. */
  bar?: React.ReactNode;
  to?: To;
  /** Accessible name of the link when the title is not plain text. */
  label?: string;
  linkId?: string;
  linkTestId?: string;
  /** Animate shared elements into the page this row opens. */
  viewTransition?: boolean;
  children?: React.ReactNode;
  className?: string;
} & Omit<React.HTMLAttributes<HTMLDivElement>, "title">): JSX.Element {
  if (keepTrailingInline) {
    return (
      <div
        className={cn(
          "relative min-w-0",
          to && "transition-colors hover:bg-surface-hover",
          className
        )}
        {...props}
      >
        <div className="grid min-h-14 min-w-0 grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center px-3 py-2.5">
          {icon ? (
            <div className="col-start-1 row-start-1 row-end-3 mr-3 self-center">
              {icon}
            </div>
          ) : null}
          <div className="col-start-2 row-start-1 min-w-0 truncate text-body-md font-medium text-foreground">
            {to ? (
              <Link
                to={to}
                id={linkId}
                data-testid={linkTestId}
                viewTransition={viewTransition}
                state={viewTransition ? OPENED_FROM_PARENT : undefined}
                aria-label={label}
                className="rounded-sm focus-visible:outline-none after:absolute after:inset-0 after:rounded-[inherit] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
              >
                {title}
              </Link>
            ) : (
              title
            )}
          </div>
          {trailing ? (
            <div className="col-start-3 row-start-1 ml-2 flex shrink-0 items-center justify-self-end sm:row-end-3 sm:ml-3 sm:self-center">
              {trailing}
            </div>
          ) : null}
          {meta ? (
            <div
              className={cn(
                "col-start-2 col-end-4 row-start-2 mt-0.5 min-w-0 break-words text-body-sm sm:col-end-3",
                TONE_TEXT[metaTone]
              )}
            >
              {meta}
            </div>
          ) : null}
          {to ? (
            <div className="col-start-4 row-start-1 row-end-3 ml-2 flex shrink-0 items-center self-center">
              <ChevronRight
                className="pointer-events-none size-4 text-muted-foreground"
                aria-hidden="true"
              />
            </div>
          ) : null}
        </div>
        {children ? (
          <div className="relative z-sticky px-3 pb-3">{children}</div>
        ) : null}
        {bar}
      </div>
    );
  }
  return (
    <div
      className={cn(
        "relative min-w-0",
        to && "transition-colors hover:bg-surface-hover",
        className
      )}
      {...props}
    >
      <div className="flex min-h-14 min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
        <div className="flex min-w-0 flex-1 basis-48 items-center gap-3">
          {icon}
          <div className="min-w-0 flex-1">
            <div className="truncate text-body-md font-medium text-foreground">
              {to ? (
                <Link
                  to={to}
                  id={linkId}
                  data-testid={linkTestId}
                  viewTransition={viewTransition}
                  state={viewTransition ? OPENED_FROM_PARENT : undefined}
                  aria-label={label}
                  className="rounded-sm focus-visible:outline-none after:absolute after:inset-0 after:rounded-[inherit] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                >
                  {title}
                </Link>
              ) : (
                title
              )}
            </div>
            {meta ? (
              <div
                className={cn(
                  "mt-0.5 break-words text-body-sm",
                  TONE_TEXT[metaTone]
                )}
              >
                {meta}
              </div>
            ) : null}
          </div>
        </div>
        {trailing || to ? (
          <div className="relative z-sticky ml-auto flex shrink-0 items-center gap-2">
            {trailing}
            {to ? (
              <ChevronRight
                className="pointer-events-none size-4 text-muted-foreground"
                aria-hidden="true"
              />
            ) : null}
          </div>
        ) : null}
      </div>
      {children ? (
        <div className="relative z-sticky px-3 pb-3">{children}</div>
      ) : null}
      {bar}
    </div>
  );
}

/** A measured share of something, such as CPU or memory in use. */
export function Meter({
  value,
  tone = "primary",
  label,
}: {
  value: number;
  tone?: "primary" | "warning";
  label: string;
}): JSX.Element {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
    >
      <div
        className={cn(
          "h-full rounded-full transition-[width] duration-500",
          tone === "primary" ? "bg-primary" : "bg-warning"
        )}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

/**
 * Where a multi-step operation stands: finished steps filled, the current
 * one pulsing. Operations report steps, not percentages, so nothing here
 * pretends to know how far through a step they are.
 */
export function StepBar({
  steps,
  current,
  label,
}: {
  steps: number;
  /** Zero-based; null when the step is unknown (the bar pulses whole). */
  current: number | null;
  label: string;
}): JSX.Element {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={steps}
      {...(current === null ? {} : { "aria-valuenow": current })}
      className="flex h-1.5 w-full gap-1"
    >
      {Array.from({ length: steps }, (_, index) => (
        <div
          key={index}
          className={cn(
            "h-full flex-1 rounded-full",
            current === null
              ? "animate-pulse bg-primary/line-strong"
              : index < current
                ? "bg-primary"
                : index === current
                  ? "animate-pulse bg-primary/line-strong"
                  : "bg-muted"
          )}
        />
      ))}
    </div>
  );
}

/** A subsection heading inside a page, matching Settings' group labels. */
export function Group({
  title,
  actions,
  id,
  hideTitle = false,
  children,
  "data-testid": testId,
}: {
  "data-testid"?: string;
  title: string;
  actions?: React.ReactNode;
  id?: string;
  /** Where a tab already names it. */
  hideTitle?: boolean;
  children: React.ReactNode;
}): JSX.Element {
  const headingId = React.useId();
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      data-testid={testId}
      className="min-w-0 scroll-mt-4 space-y-2"
    >
      {hideTitle && !actions ? (
        <h3 id={headingId} className="sr-only">
          {title}
        </h3>
      ) : (
        <div className="flex min-h-7 items-center justify-between gap-2">
          <h3
            id={headingId}
            className={hideTitle ? "sr-only" : "section-label"}
          >
            {title}
          </h3>
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}
