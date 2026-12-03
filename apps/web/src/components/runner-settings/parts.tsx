import * as React from "react";
import { ChevronRight } from "lucide-react";
import { Link, type To } from "react-router-dom";

import { panelFrame } from "@/components/ui/card";
import { cn } from "@/lib/utils";
/**
 * A view-transition-name shared by an element on two pages (a list row and
 * the detail page it opens), so the browser morphs one into the other.
 */
export function sharedName(kind: string, id: string): React.CSSProperties {
  return { viewTransitionName: `${kind}-${id.replace(/[^\w-]/g, "_")}` };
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
          <div className="relative z-10 ml-auto flex shrink-0 items-center gap-2">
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
        <div className="relative z-10 px-3 pb-3">{children}</div>
      ) : null}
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
