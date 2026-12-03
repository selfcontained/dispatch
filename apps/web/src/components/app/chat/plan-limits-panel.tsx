import type { PlanWindow, ProviderPlan } from "@dispatch/shared";
import { AlertTriangle, ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";

import { AgentTypeIcon } from "@/components/app/agent-type-icon";
import { IconButton } from "@/components/ui/icon-button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Hint } from "@/components/ui/tooltip";
import { AGENT_TYPE_LABELS } from "@/lib/agent-types";
import { cn } from "@/lib/utils";

import {
  formatCredits,
  formatExtraUsage,
  hasExpiringResets,
  remainingPercent,
  reportAge,
  resetsIn,
} from "./composer-meta-format";

/** Badge border/fill/text styles per engine icon container. */
export const ENGINE_ICON: Record<string, string> = {
  codex: "border-engine-codex/line bg-engine-codex/tint text-engine-codex",
  claude: "border-engine-claude/line bg-engine-claude/tint text-engine-claude",
  antigravity:
    "border-engine-antigravity/line bg-engine-antigravity/tint text-engine-antigravity",
};

const ENGINE_ROWS: Record<
  ProviderPlan["engine"],
  { spend: boolean; credits: boolean; resets: boolean }
> = {
  claude: { spend: true, credits: false, resets: false },
  codex: { spend: false, credits: true, resets: true },
  antigravity: { spend: false, credits: false, resets: false },
};

const TABLE_GRID_CLASS =
  "grid grid-cols-[minmax(0,1fr)_3.125rem_3.125rem_2.75rem_1.75rem] pointer-coarse:grid-cols-[minmax(0,1fr)_3.125rem_3.125rem_2.75rem_2.75rem] items-center gap-x-1.5 sm:grid-cols-[minmax(0,1fr)_3.5rem_3.5rem_3.25rem_1.75rem] sm:pointer-coarse:grid-cols-[minmax(0,1fr)_3.5rem_3.5rem_3.25rem_2.75rem] sm:gap-x-2";

type WindowSplit = {
  fiveHour: PlanWindow | null;
  weekly: PlanWindow | null;
  extraWindows: PlanWindow[];
};

function splitWindows(windows: readonly PlanWindow[]): WindowSplit {
  let fiveHour: PlanWindow | null = null;
  let weekly: PlanWindow | null = null;
  const extraWindows: PlanWindow[] = [];

  for (const w of windows) {
    if (
      !fiveHour &&
      (w.id === "session" ||
        w.id === "gemini-5h" ||
        /^(gemini\s+)?5-?hour$/i.test(w.label))
    ) {
      fiveHour = w;
      continue;
    }
    if (
      !weekly &&
      (w.id === "weekly" ||
        w.id === "weekly_all" ||
        w.id === "gemini-weekly" ||
        /^(gemini\s+)?weekly$/i.test(w.label))
    ) {
      weekly = w;
      continue;
    }
    extraWindows.push(w);
  }
  return { fiveHour, weekly, extraWindows };
}

function thresholdTone(
  usedPercent: number,
  severity?: string
): "ok" | "warning" | "danger" {
  if (severity) {
    return severity === "normal"
      ? "ok"
      : severity === "warning"
        ? "warning"
        : "danger";
  }
  return usedPercent >= 90 ? "danger" : usedPercent >= 70 ? "warning" : "ok";
}

function barColorClass(usedPercent: number, severity?: string): string {
  const tone = thresholdTone(usedPercent, severity);
  return tone === "danger"
    ? "bg-danger"
    : tone === "warning"
      ? "bg-warning"
      : "bg-success";
}

function ringRoleStroke(
  role: "weekly" | "fiveHour",
  usedPercent: number,
  severity?: string
): string {
  const tone = thresholdTone(usedPercent, severity);
  if (tone === "danger") return "text-danger";
  if (tone === "warning") return "text-warning";
  return role === "weekly" ? "text-status-done" : "text-success";
}

function shortReset(iso: string | null, now: number): string | null {
  const full = resetsIn(iso, now);
  if (!full) return null;
  return full.replace(/^in\s+/, "");
}

function detailsLabel(plan: ProviderPlan, extraCount: number): string {
  if (extraCount > 0) {
    return `+${extraCount} ${extraCount === 1 ? "limit" : "limits"}`;
  }
  if (plan.engine === "codex") return "Credits & resets";
  if (plan.engine === "claude") return "Extra usage";
  return "Details";
}

function hasExtraDetails(plan: ProviderPlan, extraCount: number): boolean {
  const rows = ENGINE_ROWS[plan.engine];
  return (
    extraCount > 0 ||
    rows.spend ||
    rows.credits ||
    rows.resets ||
    Boolean(plan.spend || plan.credits || plan.limitResets)
  );
}

function formatReportedTooltip(plan: ProviderPlan): string | undefined {
  if (!plan.observedAt) return undefined;
  return `Reported ${new Date(plan.observedAt).toLocaleString()}${
    plan.source === "local"
      ? " — read from the engine's files on this machine"
      : ""
  }`;
}

function ExpiringResetBadge({
  plan,
  now,
}: {
  plan: ProviderPlan;
  now: number;
}): JSX.Element | null {
  if (plan.engine !== "codex" || !hasExpiringResets(plan.limitResets, now)) {
    return null;
  }
  return (
    <span
      className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-primary/tint-strong px-1.5 py-0.5 text-label-xs font-medium text-primary"
      data-testid="usage-codex-row-expiring"
      title="A Codex reset credit expires within seven days"
    >
      <span
        className="h-1.5 w-1.5 rounded-full bg-primary"
        aria-hidden="true"
      />
      Reset expiring
    </span>
  );
}

function PlanStatusDot({
  plan,
  age,
  reported,
}: {
  plan: ProviderPlan;
  age: string | null;
  reported: string | undefined;
}): JSX.Element | null {
  if (plan.limitReached) {
    return (
      <Hint
        label={[
          "Limit reached — requests are refused until a window resets",
          reported,
        ]
          .filter(Boolean)
          .join("\n")}
      >
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger"
          role="img"
          aria-label="Limit reached"
        />
      </Hint>
    );
  }
  if (plan.checking) {
    return (
      <Hint label={plan.unavailableReason ?? "Checking plan usage…"}>
        <span
          className="inline-flex shrink-0 items-center text-muted-foreground"
          role="status"
          aria-label={plan.unavailableReason ?? "Checking plan usage…"}
        >
          <Spinner className="size-icon-sm" />
        </span>
      </Hint>
    );
  }
  if (plan.unavailableReason) {
    return (
      <Hint
        label={[plan.unavailableReason, reported].filter(Boolean).join("\n")}
      >
        <span
          className="inline-flex shrink-0 items-center text-warning"
          role="img"
          aria-label={plan.unavailableReason}
        >
          <AlertTriangle className="size-icon-sm" aria-hidden="true" />
        </span>
      </Hint>
    );
  }
  if (age === "live") {
    return (
      <Hint label={reported ?? "Live"}>
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-success"
          role="img"
          aria-label="Live"
        />
      </Hint>
    );
  }
  return null;
}

/**
 * Smoothly animates expandable provider details open and closed while keeping
 * collapsed controls immediately inert and out of keyboard Tab order.
 */
function AnimatedDrawer({
  id,
  open,
  children,
}: {
  id: string;
  open: boolean;
  children: ReactNode;
}): JSX.Element {
  return (
    <div
      id={id}
      ref={(el) => {
        if (el) el.inert = !open;
      }}
      className={cn(
        "grid transition-[grid-template-rows,opacity,margin-top,visibility] duration-[350ms] ease-out motion-reduce:transition-none",
        open
          ? "visible mt-2.5 grid-rows-[1fr] opacity-100"
          : "invisible pointer-events-none mt-0 grid-rows-[0fr] opacity-0"
      )}
      aria-hidden={!open}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

/** Single chevron icon that rotates smoothly when toggling details. */
function RotatingChevron({ open }: { open: boolean }): JSX.Element {
  return (
    <ChevronRight
      className={cn(
        "h-3.5 w-3.5 shrink-0 transition-transform duration-[350ms] ease-out motion-reduce:transition-none",
        open && "rotate-90"
      )}
      aria-hidden="true"
    />
  );
}

/** Concentric progress rings encoding Weekly (outer) and 5-hour (inner) remaining quota. */
function ConcentricRing({
  weekly,
  fiveHour,
}: {
  weekly: PlanWindow | null;
  fiveHour: PlanWindow | null;
}): JSX.Element {
  const outerR = 17;
  const innerR = 11;
  const outerCirc = 2 * Math.PI * outerR;
  const innerCirc = 2 * Math.PI * innerR;
  const wkPct = weekly ? remainingPercent(weekly.usedPercent) : null;
  const fhPct = fiveHour ? remainingPercent(fiveHour.usedPercent) : null;

  return (
    <div className="relative h-11 w-11 shrink-0" data-ring="concentric">
      <svg
        className="h-full w-full -rotate-90"
        viewBox="0 0 44 44"
        aria-hidden="true"
      >
        {weekly ? (
          <>
            <circle
              cx="22"
              cy="22"
              r={outerR}
              fill="none"
              stroke="currentColor"
              strokeWidth="3.5"
              className="text-border/veil"
            />
            {wkPct !== null ? (
              <circle
                cx="22"
                cy="22"
                r={outerR}
                fill="none"
                stroke="currentColor"
                strokeWidth="3.5"
                strokeLinecap="round"
                strokeDasharray={outerCirc}
                strokeDashoffset={outerCirc * (1 - wkPct / 100)}
                className={ringRoleStroke(
                  "weekly",
                  weekly.usedPercent,
                  weekly.severity
                )}
              />
            ) : null}
          </>
        ) : null}
        {fiveHour ? (
          <>
            <circle
              cx="22"
              cy="22"
              r={innerR}
              fill="none"
              stroke="currentColor"
              strokeWidth="3.5"
              className="text-border/line-strong"
            />
            {fhPct !== null ? (
              <circle
                cx="22"
                cy="22"
                r={innerR}
                fill="none"
                stroke="currentColor"
                strokeWidth="3.5"
                strokeLinecap="round"
                strokeDasharray={innerCirc}
                strokeDashoffset={innerCirc * (1 - fhPct / 100)}
                className={ringRoleStroke(
                  "fiveHour",
                  fiveHour.usedPercent,
                  fiveHour.severity
                )}
              />
            ) : null}
          </>
        ) : null}
      </svg>
    </div>
  );
}

function WindowStatCell({
  window,
  role,
  now,
}: {
  window: PlanWindow | null;
  role: "weekly" | "fiveHour";
  now: number;
}): JSX.Element {
  if (!window) return <div />;
  const pct = remainingPercent(window.usedPercent);
  const reset = shortReset(window.resetsAt, now);
  const tone = thresholdTone(window.usedPercent, window.severity);
  return (
    <div
      className="text-center leading-tight"
      role="progressbar"
      aria-label={`${window.label} capacity left`}
      aria-valuenow={pct ?? undefined}
      aria-valuetext={pct === null ? "not reported yet" : `${pct}% left`}
      title={pct === null ? "not reported yet" : `${pct}% left`}
    >
      <div
        className={cn(
          "text-body-sm font-semibold tabular-nums",
          tone === "danger"
            ? "text-danger"
            : tone === "warning"
              ? "text-warning"
              : role === "weekly"
                ? "text-status-done"
                : "text-success"
        )}
      >
        {pct === null ? "—" : `${pct}%`}
      </div>
      {reset ? (
        <div className="whitespace-nowrap text-label-xs text-faint">
          {reset}
        </div>
      ) : null}
    </div>
  );
}

function PlanExtraDetails({
  plan,
  extraWindows,
  now,
  renderResetButton,
}: {
  plan: ProviderPlan;
  extraWindows: PlanWindow[];
  now: number;
  renderResetButton: (plan: ProviderPlan) => JSX.Element;
}): JSX.Element | null {
  const rows = ENGINE_ROWS[plan.engine] ?? {
    spend: false,
    credits: false,
    resets: false,
  };
  if (!hasExtraDetails(plan, extraWindows.length)) return null;

  return (
    <div className="space-y-2 rounded-md border border-border-subtle bg-background/soft p-2.5">
      {extraWindows.length > 0 ? (
        <div className="space-y-2">
          {extraWindows.map((w) => {
            const pct = remainingPercent(w.usedPercent);
            const reset = shortReset(w.resetsAt, now);
            return (
              <div key={w.id} className="space-y-1">
                <div className="flex items-baseline justify-between gap-2 text-label-sm">
                  <span className="flex items-baseline gap-1.5">
                    <span className="font-medium text-foreground">
                      {w.label}
                    </span>
                    {reset ? (
                      <span className="text-faint">resets in {reset}</span>
                    ) : null}
                  </span>
                  <span className="font-semibold tabular-nums text-foreground">
                    {pct === null ? "—" : `${pct}% left`}
                  </span>
                </div>
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full bg-surface-hover"
                  role="progressbar"
                  aria-label={`${w.label} capacity left`}
                  aria-valuenow={pct ?? undefined}
                  aria-valuetext={
                    pct === null ? "not reported yet" : `${pct}% left`
                  }
                  title={pct === null ? "not reported yet" : `${pct}% left`}
                >
                  {pct !== null ? (
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width]",
                        barColorClass(w.usedPercent, w.severity)
                      )}
                      style={{ width: `${pct}%` }}
                    />
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {rows.spend || plan.spend ? (
        <div className="flex items-center justify-between gap-2 rounded-sm bg-surface-subtle px-2.5 py-1.5 text-label-sm">
          <span className="text-muted-foreground">Extra usage</span>
          <span
            className="font-medium tabular-nums text-foreground"
            data-testid={`usage-plan-spend-${plan.engine}`}
          >
            {formatExtraUsage(plan.spend)}
          </span>
        </div>
      ) : null}

      {rows.credits || plan.credits ? (
        <div className="flex items-center justify-between gap-2 rounded-sm bg-surface-subtle px-2.5 py-1.5 text-label-sm">
          <span className="text-muted-foreground">Credits</span>
          <span className="font-semibold tabular-nums text-foreground">
            {formatCredits(plan.credits)}
          </span>
        </div>
      ) : null}

      {rows.resets || plan.limitResets ? (
        <div className="rounded-sm bg-surface-subtle px-2.5 py-2">
          {renderResetButton(plan)}
        </div>
      ) : null}
    </div>
  );
}

function PlanTableHeader(): JSX.Element {
  return (
    <div
      className={cn(
        TABLE_GRID_CLASS,
        "rounded-t-md border-b border-border-subtle bg-surface/line-strong px-2.5 py-1.5 text-label-xs font-medium uppercase tracking-normal text-muted-foreground sm:px-3 sm:tracking-wide"
      )}
    >
      <span>Agent</span>
      <span className="flex items-center justify-center gap-1 whitespace-nowrap">
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-success"
          aria-hidden="true"
        />
        5-hour
      </span>
      <span className="flex items-center justify-center gap-1 whitespace-nowrap">
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-status-done"
          aria-hidden="true"
        />
        Weekly
      </span>
      <span className="sr-only">Rings</span>
      <span className="sr-only">Details</span>
    </div>
  );
}

/** Single-column table skeleton matching PlanLimitsPanel's geometry while fetching. */
export function PlanLimitsTableSkeleton({
  visibleEngines,
}: {
  visibleEngines: ProviderPlan["engine"][];
}): JSX.Element {
  return (
    <div
      className="rounded-md border bg-surface-subtle"
      data-testid="usage-plan-cards"
      aria-busy="true"
    >
      <PlanTableHeader />
      <div className="divide-y divide-border-subtle">
        {visibleEngines.map((engine) => (
          <div
            key={engine}
            className={cn(TABLE_GRID_CLASS, "px-2.5 py-2 sm:px-3")}
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-1.5">
                <AgentTypeIcon
                  type={engine}
                  className={cn("h-4 w-4", ENGINE_ICON[engine])}
                />
                <span className="truncate font-medium text-foreground">
                  {AGENT_TYPE_LABELS[engine]}
                </span>
              </div>
              <div className="pl-[22px]">
                <Skeleton className="h-2.5 w-14" />
              </div>
            </div>
            <div className="flex flex-col items-center gap-1">
              <Skeleton className="h-3 w-8" />
              <Skeleton className="h-2.5 w-10" />
            </div>
            <div className="flex flex-col items-center gap-1">
              <Skeleton className="h-3 w-8" />
              <Skeleton className="h-2.5 w-10" />
            </div>
            <div className="flex justify-end">
              <Skeleton className="h-11 w-11 rounded-full" />
            </div>
            <div className="flex justify-end">
              <Skeleton className="size-7 rounded-md pointer-coarse:size-11" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Single-key concentric rings table for enabled subscription plans: fixed column
 * alignment across engines with expandable secondary quotas, credits, and resets.
 */
export function PlanLimitsPanel({
  providers,
  now,
  renderResetButton,
}: {
  providers: ProviderPlan[];
  now: number;
  renderResetButton: (plan: ProviderPlan) => JSX.Element;
}): JSX.Element {
  const [expanded, setExpanded] = useState<ProviderPlan["engine"] | null>(null);

  return (
    <div
      className="rounded-md border bg-surface-subtle"
      data-testid="usage-plan-cards"
    >
      <PlanTableHeader />

      <div className="divide-y divide-border-subtle">
        {providers.map((plan) => {
          const { fiveHour, weekly, extraWindows } = splitWindows(plan.windows);
          const expandable = hasExtraDetails(plan, extraWindows.length);
          const isOpen = expanded === plan.engine;
          const age = reportAge(plan.observedAt, plan.source, now);
          const reported = formatReportedTooltip(plan);
          const cue = detailsLabel(plan, extraWindows.length);
          const drawerId = `usage-plan-${plan.engine}-details`;
          const showNonLiveAge = Boolean(
            age && age !== "live" && !plan.limitReached
          );

          return (
            <div
              key={plan.engine}
              className="px-2.5 py-2 sm:px-3"
              data-engine={plan.engine}
              data-testid={`usage-plan-${plan.engine}`}
            >
              <div className={TABLE_GRID_CLASS}>
                <div className="min-w-0 space-y-0.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <AgentTypeIcon
                      type={plan.engine}
                      className={cn(
                        "h-4 w-4 shrink-0",
                        ENGINE_ICON[plan.engine]
                      )}
                    />
                    <span className="truncate font-medium text-foreground">
                      {AGENT_TYPE_LABELS[plan.engine]}
                    </span>
                    <PlanStatusDot plan={plan} age={age} reported={reported} />
                  </div>
                  {plan.plan ||
                  plan.limitReached ||
                  showNonLiveAge ||
                  (plan.engine === "codex" &&
                    hasExpiringResets(plan.limitResets, now)) ? (
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5 pl-[22px] text-label-sm text-muted-foreground">
                      {plan.plan ? (
                        <span className="min-w-0 truncate">{plan.plan}</span>
                      ) : null}
                      {plan.limitReached ? (
                        <span
                          className="inline-flex items-center whitespace-nowrap rounded-full bg-danger/tint px-1.5 py-0.5 text-label-xs font-medium text-danger"
                          role="status"
                          title={[
                            "Limit reached — requests are refused until a window resets",
                            reported,
                          ]
                            .filter(Boolean)
                            .join("\n")}
                          data-testid={`usage-plan-limit-${plan.engine}`}
                        >
                          Limit reached
                        </span>
                      ) : null}
                      {showNonLiveAge ? (
                        <span
                          className="whitespace-nowrap text-label-xs text-faint"
                          title={reported}
                          data-testid={`usage-plan-age-${plan.engine}`}
                        >
                          {age}
                        </span>
                      ) : null}
                      <ExpiringResetBadge plan={plan} now={now} />
                    </div>
                  ) : null}
                </div>

                <WindowStatCell window={fiveHour} role="fiveHour" now={now} />
                <WindowStatCell window={weekly} role="weekly" now={now} />
                <div className="flex justify-end">
                  {plan.windows.length > 0 ? (
                    <ConcentricRing weekly={weekly} fiveHour={fiveHour} />
                  ) : null}
                </div>

                {expandable ? (
                  <IconButton
                    size="icon-sm"
                    variant="secondary"
                    label={`${AGENT_TYPE_LABELS[plan.engine]} ${cue}`}
                    tooltip={cue}
                    aria-expanded={isOpen}
                    aria-controls={drawerId}
                    className={
                      isOpen
                        ? "border-primary/line-strong bg-surface-selected text-foreground"
                        : undefined
                    }
                    onClick={() =>
                      setExpanded((cur) =>
                        cur === plan.engine ? null : plan.engine
                      )
                    }
                  >
                    <RotatingChevron open={isOpen} />
                  </IconButton>
                ) : (
                  <span />
                )}
              </div>

              {plan.checking ? (
                <p
                  className="mt-1 break-words pl-[22px] text-label-sm text-muted-foreground"
                  role="status"
                  data-testid={`usage-plan-checking-${plan.engine}`}
                >
                  Checking…
                </p>
              ) : plan.unavailableReason ? (
                <p
                  className={cn(
                    "mt-1 break-words pl-[22px] text-label-sm",
                    plan.windows.length > 0
                      ? "text-warning"
                      : "text-muted-foreground"
                  )}
                  role="status"
                  data-testid={`usage-plan-unavailable-${plan.engine}`}
                >
                  {plan.unavailableReason}
                </p>
              ) : null}

              {expandable ? (
                <AnimatedDrawer id={drawerId} open={isOpen}>
                  <PlanExtraDetails
                    plan={plan}
                    extraWindows={extraWindows}
                    now={now}
                    renderResetButton={renderResetButton}
                  />
                </AnimatedDrawer>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
