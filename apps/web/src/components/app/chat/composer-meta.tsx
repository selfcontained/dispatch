import {
  PlanLimits,
  UsageDetails,
  useNow,
} from "@/components/runner-engines/provider-usage";
export { UseResetButton } from "@/components/runner-engines/provider-usage";
import { useDefaultEngineScope } from "@/hooks/use-default-engine-scope";
import type {
  AgentUsageResponse,
  ProviderPlan,
  EngineScope,
} from "@dispatch/shared";
import { Gauge } from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";

import { useDashboardContext } from "@/components/app/dashboard-context";
import { type Agent } from "@/components/app/types";
import type { AgentType } from "@/lib/agent-types";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/tooltip";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useAgentUsage } from "@/hooks/use-agent-usage";
import { QUIET, RunnerStatus } from "./composer-agent-controls";
import { useScopedProviderUsage } from "@/hooks/use-runner-engines";
import { cn } from "@/lib/utils";

import {
  contextRemainingPercent,
  hasExpiringResets,
  remainingPercent,
  reportAge,
} from "./composer-meta-format";

/**
 * Controls beside the recipients under the composer: which model the session runs (a picker)
 * and what it has used (context, cost, tokens, and the plan's limits). With no
 * agent selected, the usage chip still opens the plans' limits.
 */
/** The newest turn's usage as the stream delivers it: context so far, and cost where the engine reports one. */
type LiveUsage = { used: number; size: number; costUsd: number | null };

/**
 * The usage report with a running turn's figures laid over it. The report
 * is read when a turn starts or settles; while one runs, the stream's own
 * turn entry carries the context as it fills, so nothing needs polling. A
 * settled turn is never laid over the report: the report is the newer word.
 */
export function withLiveUsage(
  usage: AgentUsageResponse | undefined,
  live: LiveUsage | null
): AgentUsageResponse | undefined {
  if (!usage || !live) return usage;
  return {
    ...usage,
    context: { used: live.used, size: live.size },
    sessionCost:
      live.costUsd === null
        ? usage.sessionCost
        : { amount: live.costUsd, currency: "USD" },
  };
}

export type ComposerUsageControl = { open: () => void };

export function ComposerMeta({
  agentId,
  agent,
  active,
  liveUsage,
  turnKey,
  enabledAgentTypes,
  modelControl,
  usageControlRef,
}: {
  /** Model and effort as the row's left anchor, when they live here. */
  modelControl?: ReactNode;
  agentId: string | null;
  agent: Agent | null;
  active: boolean;
  /** The newest turn's usage from the stream, when it has reported any. */
  liveUsage: LiveUsage | null;
  /** Changes when a turn starts or settles; the usage is read again then. */
  turnKey: string;
  enabledAgentTypes?: AgentType[];
  usageControlRef?: Ref<ComposerUsageControl>;
}): JSX.Element | null {
  const dashboard = useDashboardContext();
  const effectiveEnabled = enabledAgentTypes ?? dashboard?.enabledAgentTypes;
  const visibleEngines = useMemo(
    () =>
      effectiveEnabled
        ? ENGINES.filter(
            (engine) =>
              effectiveEnabled.includes(engine) || agent?.type === engine
          )
        : ENGINES,
    [effectiveEnabled, agent?.type]
  );
  const query = useAgentUsage(agentId, active);
  const { refresh } = query;
  useEffect(() => {
    if (agentId) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new turn state only
  }, [turnKey]);
  const usage = withLiveUsage(query.data, liveUsage);
  if (agentId && !agent) return null;
  return (
    <div
      className={cn(
        "composer-meta flex min-w-0 items-center justify-between gap-1 md:gap-4",
        agentId && agent && "composer-meta-with-agent"
      )}
      data-testid="composer-meta"
    >
      {agentId && agent ? (
        <>
          {modelControl ? (
            <div className="flex min-w-0 shrink items-center">
              {modelControl}
            </div>
          ) : null}
          <div
            className={cn(
              "composer-usage-controls contents md:flex md:shrink-0 md:items-center md:gap-4",
              // On desktop, status gathers on the right of the model.
              modelControl && "md:ml-auto"
            )}
          >
            <SessionUsageChip agent={agent} usage={usage} />
            <PlansChip
              visibleEngines={visibleEngines}
              requestedScope={agent.engineScope}
              quota={agent.status === "running" ? usage?.quota : undefined}
              refreshSession={agent.status === "running" ? refresh : undefined}
              controlRef={usageControlRef}
            />
          </div>
          {/* The runner ends the row; a single-runner setup needs no slot. */}
          <span
            className={cn(
              "composer-runner-slot flex items-center justify-end empty:hidden",
              !modelControl && "md:ml-auto"
            )}
          >
            <RunnerStatus agent={agent} />
          </span>
        </>
      ) : (
        <div className="composer-usage-controls flex shrink-0 items-center gap-2">
          <PlansChip
            visibleEngines={visibleEngines}
            controlRef={usageControlRef}
          />
        </div>
      )}
    </div>
  );
}

const PANEL_CLASSES = cn(
  "z-drawer-panel max-h-[75vh] w-[22rem] max-w-[calc(100vw-1rem)] space-y-4 overflow-y-auto p-3 text-body-sm",
  "data-[state=open]:animate-usage-panel-in-up data-[state=open]:data-[side=bottom]:animate-usage-panel-in-down",
  "data-[state=closed]:animate-usage-panel-out-up data-[state=closed]:data-[side=bottom]:animate-usage-panel-out-down",
  "motion-reduce:!animate-none"
);

/** Current session details: context window, token breakdown, and session cost. */
function SessionUsageChip({
  agent,
  usage,
}: {
  agent: Agent;
  usage: AgentUsageResponse | undefined;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const percent = contextRemainingPercent(usage);
  // One shape in every state: before the engine reports its window the value
  // is a placeholder; token counts are in the panel.
  const value = percent === null ? "–%" : `${percent}%`;
  const usageLabel =
    percent === null
      ? "Context: not reported yet"
      : `Context: ${percent}% left`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Hint label={usageLabel}>
          <Button
            type="button"
            variant="ghost"
            size="pill"
            className={cn(QUIET, "shrink-0 tabular-nums")}
            aria-label={usageLabel}
            data-testid="composer-usage-chip"
          >
            <ContextMeter percent={percent} />
            <span className="min-w-[4ch] text-left">{value}</span>
          </Button>
        </Hint>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="top"
        className={PANEL_CLASSES}
        data-testid="composer-usage-panel"
      >
        <UsageDetails usage={usage} agentType={agent.type ?? null} />
      </PopoverContent>
    </Popover>
  );
}

const ENGINES: ProviderPlan["engine"][] = ["codex", "claude", "antigravity"];

/** Subscription plan limits across enabled agent providers. */
function PlansChip({
  visibleEngines,
  requestedScope,
  quota,
  refreshSession,
  controlRef,
}: {
  visibleEngines: ProviderPlan["engine"][];
  requestedScope?: EngineScope;
  quota?: AgentUsageResponse["quota"];
  refreshSession?: () => void;
  controlRef?: Ref<ComposerUsageControl>;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  // Read once on mount (including a closed chip), then use the shared cache.
  // No network polling: the local clock alone keeps expiry reminders current.
  const scope = useDefaultEngineScope(requestedScope);
  const plans = useScopedProviderUsage(scope, true, open);
  const { isStale, refetch } = plans;
  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      // A quota push can land after the last turn's usage was read.
      if (next) void refreshSession?.();
      // Preserve the old open-time stale refresh without forcing a provider read.
      if (next && plans.configured !== false && isStale) void refetch();
    },
    [isStale, plans.configured, refetch, refreshSession]
  );
  useImperativeHandle(
    controlRef,
    () => ({
      open: () => {
        returnFocus.current =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        handleOpenChange(true);
      },
    }),
    [handleOpenChange]
  );
  const now = useNow(true);
  const account = plans.data?.providers.find((p) => p.engine === quota?.engine);
  const expiring =
    plans.configured !== false &&
    (plans.data?.providers ?? []).some(
      (plan) =>
        plan.engine === "codex" && hasExpiringResets(plan.limitResets, now)
    );
  const chipLabel = expiring
    ? "Usage · Codex reset credit expires within seven days"
    : "Usage";
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) returnFocus.current = null;
        handleOpenChange(next);
      }}
    >
      <PopoverTrigger asChild>
        <Hint label={chipLabel}>
          <Button
            type="button"
            variant="ghost"
            size="pill"
            className={cn(QUIET, "shrink-0")}
            aria-label={chipLabel}
            data-testid="composer-plans-chip"
          >
            <span className="relative inline-flex shrink-0">
              <Gauge className="size-icon-sm" aria-hidden="true" />
              {expiring ? (
                <span
                  className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-primary ring-2 ring-background"
                  aria-hidden="true"
                  data-testid="composer-usage-expiry-dot"
                />
              ) : null}
            </span>
            <span className="composer-usage-word">Usage</span>
          </Button>
        </Hint>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="top"
        onInteractOutside={() => {
          returnFocus.current = null;
        }}
        onCloseAutoFocus={(event) => {
          const target = returnFocus.current;
          returnFocus.current = null;
          if (target) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
        }}
        className={cn(
          PANEL_CLASSES,
          "w-[calc(100vw-0.5rem)] p-2.5 space-y-3 sm:w-[29.5rem] sm:p-3"
        )}
        data-testid="composer-plans-panel"
      >
        <PlanLimits
          title="Usage"
          enabled={open}
          plans={plans}
          now={now}
          scope={scope}
          configured={plans.configured}
          visibleEngines={visibleEngines}
        />
        {quota &&
          plans.configured !== false &&
          visibleEngines.includes(quota.engine) &&
          (account?.unavailableReason ||
            !account?.windows.length ||
            account.source === "local") &&
          (!account?.observedAt ||
            Date.parse(quota.observedAt) > Date.parse(account.observedAt)) && (
            <SessionPlanReading quota={quota} now={now} />
          )}
      </PopoverContent>
    </Popover>
  );
}

/** An ACP snapshot cannot identify the signed-in account used for a reset.
 * Keep it separate from the provider report and its controls. */
function SessionPlanReading({
  quota,
  now,
}: {
  quota: NonNullable<AgentUsageResponse["quota"]>;
  now: number;
}) {
  const age = reportAge(quota.observedAt, "local", now);
  const windows = quota.windows.filter(
    (w) => !w.resetsAt || Date.parse(w.resetsAt) > now
  );
  if (!age || !windows.length) return null;
  return (
    <div
      className="space-y-1 px-1 text-label-sm tabular-nums"
      data-testid="session-plan-reading"
    >
      <div className="flex justify-between gap-2 text-muted-foreground">
        <span>{quota.engine === "claude" ? "Claude" : "Codex"} session</span>
        <span>{age}</span>
      </div>
      {windows.map((w) => (
        <div key={w.kind} className="flex justify-between gap-2">
          <span>{w.kind === "weekly" ? "Weekly" : "5-hour"}</span>
          <span>{remainingPercent(w.usedPercent)}% left</span>
        </div>
      ))}
    </div>
  );
}

/**
 * How much context is left, as a ring that is full when the window is empty.
 * Unreported, the track shows alone.
 */
function ContextMeter({ percent }: { percent: number | null }): JSX.Element {
  const left = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const r = 5;
  const c = 2 * Math.PI * r;
  return (
    <svg
      viewBox="0 0 14 14"
      aria-hidden="true"
      className="size-3.5 shrink-0 -rotate-90"
    >
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.25"
        strokeWidth="2"
      />
      {left > 0 ? (
        <circle
          cx="7"
          cy="7"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={`${(left / 100) * c} ${c}`}
        />
      ) : null}
    </svg>
  );
}
