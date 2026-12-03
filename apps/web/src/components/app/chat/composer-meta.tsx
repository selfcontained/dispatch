import type {
  AgentConfigOption,
  AgentUsageResponse,
  PlanLimitResets,
  PlanWindow,
  ProviderPlan,
} from "@dispatch/shared";
import { ChevronDown, Gauge, Layers, RefreshCw, Sparkles } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useDashboardContext } from "@/components/app/dashboard-context";
import { EffortPicker } from "@/components/app/effort-picker";
import { AgentTypeIcon } from "@/components/app/agent-type-icon";
import { type Agent } from "@/components/app/types";
import type { AgentType } from "@/lib/agent-types";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Hint } from "@/components/ui/tooltip";
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  agentModelLabel,
  useAgentModelCatalogData,
} from "@/hooks/use-agent-model-catalog";
import {
  useAgentConfig,
  useAgentUsage,
  useConsumeCodexReset,
  useProviderPlans,
  useSetAgentConfig,
} from "@/hooks/use-agent-usage";
import { formatTokenCount } from "@/lib/format";
import { cn } from "@/lib/utils";

import {
  choiceName,
  contextRemainingPercent,
  remainingPercent,
  formatCost,
  formatCredits,
  formatResetExpiry,
  formatResetExpiryDate,
  hasExpiringResets,
  resetExpiresSoon,
  pickableOptions,
  resetsIn,
} from "./composer-meta-format";
import { PlanLimitsPanel, PlanLimitsTableSkeleton } from "./plan-limits-panel";
import { Alert } from "@/components/ui/alert";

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

export function ComposerMeta({
  agentId,
  agent,
  active,
  liveUsage,
  turnKey,
  enabledAgentTypes,
}: {
  agentId: string | null;
  agent: Agent | null;
  active: boolean;
  /** The newest turn's usage from the stream, when it has reported any. */
  liveUsage: LiveUsage | null;
  /** Changes when a turn starts or settles; the usage is read again then. */
  turnKey: string;
  enabledAgentTypes?: AgentType[];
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
      className="composer-meta min-w-0 items-center gap-3"
      data-testid="composer-meta"
    >
      {agentId && agent ? (
        <>
          <ModelChip agentId={agentId} agent={agent} active={active} />
          <div className="flex shrink-0 items-center gap-1">
            <SessionUsageChip agent={agent} usage={usage} />
            <PlansChip visibleEngines={visibleEngines} />
          </div>
        </>
      ) : (
        <div className="col-start-2 flex shrink-0 items-center gap-1">
          <PlansChip visibleEngines={visibleEngines} />
        </div>
      )}
    </div>
  );
}

function ModelChip({
  agentId,
  agent,
  active,
}: {
  agentId: string;
  agent: Agent;
  active: boolean;
}): JSX.Element {
  const catalog = useAgentModelCatalogData();
  const config = useAgentConfig(agentId, active);
  const setConfig = useSetAgentConfig(agentId);
  const setEffort = useSetAgentConfig(agentId);
  const [open, setOpen] = useState(false);
  const options = useMemo(
    () => pickableOptions(config.data?.options ?? []),
    [config.data]
  );
  const running = config.data?.running ?? false;
  const [model, effort] = [
    options.find((o) => o.category === "model" || o.id === "model"),
    options.find((o) => o.category !== "model" && o.id !== "model"),
  ];
  const label =
    choiceName(model) ??
    (agent.model
      ? agentModelLabel(catalog, agent.type, agent.model)
      : "Default model");
  const disabled = !running || !model;

  return (
    <div className="flex min-w-0 items-center gap-1">
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setConfig.reset();
        }}
      >
        <PopoverTrigger asChild>
          <Hint
            label={
              running
                ? "Change the model"
                : "Start the agent to change its model"
            }
          >
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="min-w-0 max-w-full justify-self-start disabled:pointer-events-auto"
              disabled={disabled}
              data-testid="composer-model-chip"
            >
              <Sparkles aria-hidden="true" />
              <span className="truncate">{label}</span>
              {disabled ? null : <ChevronDown aria-hidden="true" />}
            </Button>
          </Hint>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          side="top"
          className="w-72 space-y-3 p-3"
          data-testid="composer-model-picker"
        >
          {(model ? [model] : []).map((option) => (
            <ConfigSelect
              key={option.id}
              option={option}
              disabled={setConfig.isPending}
              onChange={(value) =>
                setConfig.mutate({ configId: option.id, value })
              }
            />
          ))}
          <p className="text-label-sm text-muted-foreground">
            {setConfig.isPending
              ? "Applying…"
              : "Applies from the next turn of this session."}
          </p>
          {setConfig.error ? (
            <p role="alert" className="text-label-sm text-danger">
              {setConfig.error.message}
            </p>
          ) : null}
        </PopoverContent>
      </Popover>
      {effort ? (
        <EffortPicker
          id="composer-effort-chip"
          onOpenChange={(open) => {
            if (!open) setEffort.reset();
          }}
          compact
          value={effort.currentValue}
          choices={effort.choices}
          allowDefault={effort.choices.some(
            (choice) => choice.value === "default"
          )}
          disabled={!running}
          pending={setEffort.isPending}
          error={setEffort.error?.message}
          description="Applies from the next turn of this session."
          onChange={(value) =>
            setEffort.mutateAsync({
              configId: effort.id,
              value: value ?? "default",
            })
          }
        />
      ) : null}
    </div>
  );
}

function ConfigSelect({
  option,
  disabled,
  onChange,
}: {
  option: AgentConfigOption;
  disabled: boolean;
  onChange: (value: string) => void;
}): JSX.Element {
  const groups = useMemo(() => {
    const byGroup = new Map<string, AgentConfigOption["choices"]>();
    for (const choice of option.choices) {
      const key = choice.group ?? "";
      byGroup.set(key, [...(byGroup.get(key) ?? []), choice]);
    }
    return [...byGroup.entries()];
  }, [option.choices]);
  const id = `composer-config-${option.id}`;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-label-sm text-muted-foreground">
        {option.name}
      </label>
      <Select
        value={option.currentValue}
        onValueChange={(value) => {
          if (value !== option.currentValue) onChange(value);
        }}
        disabled={disabled}
      >
        <SelectTrigger
          id={id}
          className="h-8 text-body-sm pointer-coarse:min-h-11"
          data-testid={`composer-config-${option.id}`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {groups.map(([group, choices]) => (
            <SelectGroup key={group || "_"}>
              {group ? <SelectLabel>{group}</SelectLabel> : null}
              {choices.map((choice) => (
                <SelectItem
                  key={choice.value}
                  value={choice.value}
                  className="text-body-sm pointer-coarse:min-h-11"
                >
                  {choice.name}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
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
  const usageLabel =
    percent === null ? "Session usage" : `Context: ${percent}% left`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Hint label={usageLabel}>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0 tabular-nums"
            aria-label={usageLabel}
            data-testid="composer-usage-chip"
          >
            <Layers className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="composer-usage-full">
              {percent === null ? "Session" : `${percent}% left · context`}
            </span>
            <span className="composer-usage-short hidden">
              {percent === null ? "Session" : `${percent}% left`}
            </span>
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

/** Subscription plan limits across enabled agent providers. */
function PlansChip({
  visibleEngines,
}: {
  visibleEngines: ProviderPlan["engine"][];
}): JSX.Element {
  const [open, setOpen] = useState(false);
  // Read once on mount (including a closed chip), then use the shared cache.
  // No network polling: the local clock alone keeps expiry reminders current.
  const plans = useProviderPlans(true);
  const { isStale, refetch } = plans;
  const now = useNow(true);
  const expiring =
    visibleEngines.includes("codex") &&
    (plans.data?.providers ?? []).some(
      (plan) =>
        plan.engine === "codex" && hasExpiringResets(plan.limitResets, now)
    );
  const chipLabel = expiring
    ? "Plans · Codex reset credit expires within seven days"
    : "Plan limits";
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        // Preserve the old open-time stale refresh without forcing a provider read.
        if (next && isStale) void refetch();
      }}
    >
      <PopoverTrigger asChild>
        <Hint label={chipLabel}>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0 tabular-nums"
            aria-label={chipLabel}
            data-testid="composer-plans-chip"
          >
            <span className="relative inline-flex shrink-0">
              <Gauge className="h-3 w-3" aria-hidden="true" />
              {expiring ? (
                <span
                  className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-primary ring-2 ring-background"
                  aria-hidden="true"
                  data-testid="composer-usage-expiry-dot"
                />
              ) : null}
            </span>
            <span>Plans</span>
          </Button>
        </Hint>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="top"
        className={cn(
          PANEL_CLASSES,
          "w-[calc(100vw-0.5rem)] p-2.5 space-y-3 sm:w-[29.5rem] sm:p-3"
        )}
        data-testid="composer-plans-panel"
      >
        <PlanLimits
          enabled={open}
          plans={plans}
          now={now}
          visibleEngines={visibleEngines}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * The bar's colour: the provider's own warning level when it gives one
 * ("normal", "warning", anything worse), else by used capacity.
 */
function barTone(percent: number, severity?: string): string {
  if (severity) {
    return severity === "normal"
      ? "bg-success"
      : severity === "warning"
        ? "bg-warning"
        : "bg-danger";
  }
  return percent >= 90
    ? "bg-danger"
    : percent >= 70
      ? "bg-warning"
      : "bg-success";
}

function Bar({
  percent,
  usedPercent,
  label,
  severity,
}: {
  percent: number | null;
  usedPercent: number;
  label: string;
  severity?: string;
}): JSX.Element {
  return (
    <div
      className={BAR_TRACK_CLASS}
      role="progressbar"
      aria-label={`${label} capacity left`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
      aria-valuetext={
        percent === null ? "not reported yet" : `${percent}% left`
      }
      title={
        percent === null ? "Capacity not reported yet" : `${percent}% left`
      }
    >
      {percent !== null ? (
        <div
          className={cn("h-full rounded-full", barTone(usedPercent, severity))}
          style={{ width: `${percent}%` }}
        />
      ) : null}
    </div>
  );
}

/** A value still loading, the height of the text it will become. */
function Line({ className }: { className: string }): JSX.Element {
  return <Skeleton className={cn("my-0.5 h-3", className)} />;
}

const BAR_TRACK_CLASS = "h-1.5 w-full overflow-hidden rounded-full bg-muted";

/** The usage section with its rows in place and their values still loading. */
function UsageDetailsSkeleton({
  agentType,
}: {
  agentType: string | null;
}): JSX.Element {
  return (
    <section
      className={cn(CARD_CLASS, agentType ? ENGINE_CARD[agentType] : undefined)}
      aria-label="This agent"
      aria-busy="true"
    >
      <CardHeader engine={agentType} title="This agent" />
      <div className={CARD_BODY_CLASS}>
        <div className="space-y-1">
          <Row label="Context" value={<Line className="w-28" />} />
          <div className={BAR_TRACK_CLASS} />
        </div>
        <Row label="Session" value={<Line className="w-16" />} />
        <SplitRow label="input · output" value="" />
        <SplitRow label="cache read · write" value="" />
        {agentType === "claude" ? (
          <Row label="Session cost" value={<Line className="w-12" />} />
        ) : null}
      </div>
    </section>
  );
}

/** A label at the left and its value at the right, one line. */
function Row({
  label,
  value,
  testId,
}: {
  label: string;
  value: React.ReactNode;
  testId?: string;
}): JSX.Element {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span
        className="truncate tabular-nums text-foreground"
        data-testid={testId}
      >
        {value}
      </span>
    </div>
  );
}

/**
 * Every row is always there, "—" or an empty bar before the engine reports,
 * so nothing moves when it does. Only the per-model list depends on the
 * answer, which is read while the agent is open, before the chip is.
 */
function UsageDetails({
  usage,
  agentType,
}: {
  usage: AgentUsageResponse | undefined;
  agentType: string | null;
}): JSX.Element {
  const catalog = useAgentModelCatalogData();
  if (!usage) return <UsageDetailsSkeleton agentType={agentType} />;
  const percent = contextRemainingPercent(usage);
  const { session } = usage;
  return (
    <section
      className={cn(CARD_CLASS, agentType ? ENGINE_CARD[agentType] : undefined)}
      aria-label="This agent"
      data-testid="usage-agent-card"
    >
      <CardHeader engine={agentType} title="This agent" />
      <div className={CARD_BODY_CLASS}>
        <div className="space-y-1">
          <Row
            label="Context"
            testId="usage-context"
            value={
              usage.context && percent !== null
                ? `${formatTokenCount(usage.context.used)} / ${formatTokenCount(usage.context.size)} (${percent}% left)`
                : "not reported yet"
            }
          />
          <Bar
            percent={percent}
            label="Context"
            usedPercent={
              percent === null
                ? 0
                : Math.min(
                    100,
                    Math.round(
                      (usage.context!.used / usage.context!.size) * 100
                    )
                  )
            }
          />
        </div>
        <Row
          label="Session"
          testId="usage-session-tokens"
          value={`${formatTokenCount(session.total)} tokens`}
        />
        {/* How the session's tokens split, muted under the total. */}
        <SplitRow
          label="input · output"
          value={`${formatTokenCount(session.input)} · ${formatTokenCount(session.output)}`}
        />
        <SplitRow
          label="cache read · write"
          value={`${formatTokenCount(session.cacheRead)} · ${formatTokenCount(session.cacheWrite)}`}
        />
        {usage.byModel.length > 1
          ? usage.byModel.map((m) => (
              <SplitRow
                key={m.model}
                label={agentModelLabel(catalog, agentType, m.model)}
                title={m.model}
                value={formatTokenCount(m.tokens.total)}
              />
            ))
          : null}
        {agentType === "claude" || usage.sessionCost ? (
          <Row
            label="Session cost"
            testId="usage-session-cost"
            value={
              usage.sessionCost
                ? formatCost(
                    usage.sessionCost.amount,
                    usage.sessionCost.currency
                  )
                : "—"
            }
          />
        ) : null}
      </div>
    </section>
  );
}

/** A muted, indented detail under a row: a split of its value, or a model's share. */
function SplitRow({
  label,
  value,
  title,
}: {
  label: string;
  value: string;
  title?: string;
}): JSX.Element {
  return (
    <div className="flex items-center justify-between gap-3 pl-2 text-label-sm text-faint">
      <span className="truncate" title={title}>
        {label}
      </span>
      <span className="shrink-0 tabular-nums">{value}</span>
    </div>
  );
}

/** The cards' order, the same every time. */
const ENGINES: ProviderPlan["engine"][] = ["codex", "claude", "antigravity"];

/**
 * Each engine's tint. Every card's icon badge wears it; only the agent's
 * own card also tints its edge, to call out which engine it runs on.
 */
const ENGINE_CARD: Record<string, string> = {
  codex: "border-l-engine-codex/line-strong",
  claude: "border-l-engine-claude/line-strong",
  antigravity: "border-l-engine-antigravity/line-strong",
};
const ENGINE_ICON: Record<string, string> = {
  codex: "border-engine-codex/line bg-engine-codex/tint text-engine-codex",
  claude: "border-engine-claude/line bg-engine-claude/tint text-engine-claude",
  antigravity:
    "border-engine-antigravity/line bg-engine-antigravity/tint text-engine-antigravity",
};

/** A card's first row: the engine's icon and name, and a value at the right. */
function CardHeader({
  engine,
  title,
  detail,
  right,
}: {
  engine: string | null;
  title: string;
  detail?: string | null;
  right?: React.ReactNode;
}): JSX.Element {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        <AgentTypeIcon
          type={engine}
          className={cn("h-4 w-4", engine ? ENGINE_ICON[engine] : undefined)}
        />
        <h3 className="inline font-medium text-foreground">{title}</h3>
        {detail ? (
          <span className="truncate text-muted-foreground">· {detail}</span>
        ) : null}
      </span>
      {right}
    </div>
  );
}

const CARD_CLASS = "flex flex-col rounded-md border bg-surface-subtle p-2.5";
/** A card's rows, under its header and set in a little from it. */
const CARD_BODY_CLASS = "mt-2 flex flex-1 flex-col gap-1.5 px-0.5";

/** In the cards' fixed order; an engine the list does not know goes last. */
function inEngineOrder<T extends { engine: string }>(items: T[]): T[] {
  const rank = (engine: string) => {
    const index = ENGINES.indexOf(engine as ProviderPlan["engine"]);
    return index === -1 ? ENGINES.length : index;
  };
  return [...items].sort((a, b) => rank(a.engine) - rank(b.engine));
}

/** Now, again every 30s while `enabled`, for ages that keep counting. */
function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

function PlanLimits({
  enabled,
  plans,
  now,
  visibleEngines,
}: {
  enabled: boolean;
  plans: ReturnType<typeof useProviderPlans>;
  now: number;
  visibleEngines: ProviderPlan["engine"][];
}): JSX.Element {
  const providers = inEngineOrder(plans.data?.providers ?? []).filter((plan) =>
    visibleEngines.includes(plan.engine)
  );
  const busy = plans.isFetching || plans.refresh.isPending;
  const failure = plans.refresh.error ?? plans.error;
  // Hold the skeleton's height for the rest of the first open so the panel never
  // shrinks under the pointer when a shorter response arrives.
  const cardsRef = useRef<HTMLDivElement>(null);
  const [floor, setFloor] = useState<number>();
  useLayoutEffect(() => {
    if (!enabled) setFloor(undefined);
    else if (!plans.data && cardsRef.current)
      setFloor(cardsRef.current.offsetHeight);
  }, [enabled, plans.data]);
  return (
    <section className="space-y-3" aria-label="Plan limits">
      <div className="flex h-6 items-center justify-between gap-2">
        <h3 className="text-label-sm font-medium text-foreground">
          Plan limits
        </h3>
        {/* A failed refresh keeps the last values; say so in the header row
            rather than in a line that pushes the cards down. */}
        {failure && plans.data ? (
          <span
            className="ml-auto truncate text-label-sm text-danger"
            title={failure.message}
            data-testid="usage-plans-error"
          >
            Couldn&apos;t refresh
          </span>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="shrink-0"
          onClick={() => plans.refresh.mutate()}
          disabled={plans.refresh.isPending}
          aria-busy={busy}
          data-testid="usage-plans-refresh"
        >
          {busy ? <Spinner /> : <RefreshCw />}
          Refresh
        </Button>
      </div>
      <div ref={cardsRef} style={{ minHeight: floor }}>
        {plans.data && providers.length > 0 ? (
          <PlanLimitsPanel
            providers={providers}
            now={now}
            renderResetButton={(plan) => (
              <UseResetButton plan={plan} now={now} />
            )}
          />
        ) : plans.data ? (
          <div data-testid="usage-plan-cards">
            <p className="text-body-sm text-muted-foreground">
              No enabled providers report plan limits.
            </p>
          </div>
        ) : plans.error ? (
          <div data-testid="usage-plan-cards">
            <p className="text-danger">{plans.error.message}</p>
          </div>
        ) : (
          <PlanLimitsTableSkeleton visibleEngines={visibleEngines} />
        )}
      </div>
    </section>
  );
}

/**
 * Spend one of the account's Codex limit resets. Always offered, since a
 * reset can be used before a window is spent; nothing is sent until the
 * dialog is confirmed, and the answer shows in its place until closed.
 */
export function UseResetButton({
  plan,
  now,
}: {
  plan: ProviderPlan;
  now: number;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const consume = useConsumeCodexReset();
  const resets: PlanLimitResets | undefined = plan.limitResets;
  const available = resets?.available ?? 0;
  const expiry = formatResetExpiry(resets);
  const expiring = plan.engine === "codex" && hasExpiringResets(resets, now);
  const hasItemDates = (resets?.items ?? []).some(
    (item) => item.expiresAt && Number.isFinite(Date.parse(item.expiresAt))
  );
  const soonDates = new Set(
    (resets?.items ?? [])
      .filter(
        (item) =>
          plan.engine === "codex" &&
          available > 0 &&
          resetExpiresSoon(item.expiresAt, now)
      )
      .map((item) => formatResetExpiryDate(item.expiresAt))
      .filter((d): d is string => d !== null)
  );
  const expiryEntries = expiry
    ? expiry.split("\n").map((date, index) => {
        const soon = hasItemDates
          ? soonDates.has(date)
          : expiring && index === 0;
        return {
          key: `${index}-${date}`,
          label: date,
          soon,
          tag:
            index === 0
              ? soon
                ? "Next · Expiring soon"
                : "Next reset"
              : `Reset #${index + 1}`,
        };
      })
    : [];
  // Every way out (button, Escape, overlay) forgets the last answer, so the
  // next open asks for confirmation again rather than showing an old result.
  const close = () => {
    setOpen(false);
    consume.reset();
  };
  const outcome = consume.data
    ? consume.data.code === "ok"
      ? `Reset applied: ${consume.data.windowsReset} window${consume.data.windowsReset === 1 ? "" : "s"} reset.`
      : consume.data.code === "nothing_to_reset"
        ? "Nothing to reset right now; the credit was kept."
        : "No reset credit was available."
    : null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : close())}
    >
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-label-sm font-medium text-foreground">
              Limit resets
            </span>
            <span
              className={cn(
                "inline-flex items-center gap-1 whitespace-nowrap rounded-full px-1.5 py-0.5 text-label-xs font-medium tabular-nums",
                expiring
                  ? "bg-primary/tint-strong text-primary"
                  : available > 0
                    ? "bg-surface-hover text-foreground"
                    : "bg-surface-hover text-muted-foreground"
              )}
            >
              {expiring ? (
                <span
                  className="h-1.5 w-1.5 rounded-full bg-primary"
                  aria-hidden="true"
                />
              ) : null}
              {available} available
            </span>
          </div>
          <DialogTrigger asChild>
            <Button
              type="button"
              size="xs"
              className="shrink-0"
              disabled={available === 0}
              data-testid="usage-codex-reset"
            >
              Use a reset…
            </Button>
          </DialogTrigger>
        </div>
        <ul
          className={cn(
            "divide-y divide-border-subtle border-t border-border-subtle pt-1 text-label-sm",
            expiring ? "text-primary" : "text-faint",
            expiryEntries.length === 0 && "hidden"
          )}
          data-testid="usage-codex-reset-expiry"
          title={expiry ? `Resets expire: ${expiry}` : undefined}
        >
          {expiryEntries.map((entry) => (
            <li
              key={entry.key}
              className="flex items-center justify-between gap-2 py-1"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  className={cn(
                    "h-1.5 w-1.5 shrink-0 rounded-full",
                    entry.soon ? "bg-primary" : "bg-border"
                  )}
                  aria-hidden="true"
                />
                <span
                  className={cn(
                    "truncate tabular-nums",
                    entry.soon ? "font-medium text-primary" : "text-foreground"
                  )}
                >
                  {entry.label}
                </span>
              </span>
              <span
                className={cn(
                  "shrink-0 whitespace-nowrap text-label-xs",
                  entry.soon ? "text-primary/soft" : "text-faint"
                )}
              >
                {entry.tag}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <DialogContent busy={consume.isPending}>
        <DialogHeader>
          <DialogTitle>Use a Codex limit reset?</DialogTitle>
          <DialogDescription>
            Spends one of your {available} reset{available === 1 ? "" : "s"} and
            clears your Codex rate-limit windows right now. It cannot be undone.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">
          {/* What the reset would clear: the windows as the card shows them. */}
          <div className="space-y-1.5 rounded-md border bg-surface-subtle p-3 text-body-sm">
            <div className="text-label-sm font-medium text-foreground">
              Current usage
            </div>
            {plan.windows.map((w) => (
              <PlanWindowRow key={w.id} window={w} now={now} />
            ))}
            <div className="flex justify-between text-muted-foreground">
              <span>Credits</span>
              <span className="tabular-nums">
                {formatCredits(plan.credits)}
              </span>
            </div>
          </div>
          {resets?.items?.length ? (
            <div className="space-y-1 text-body-sm">
              <div className="text-label-sm font-medium text-foreground">
                Reset expirations · oldest first
              </div>
              <ul className="space-y-1" data-testid="usage-codex-reset-list">
                {resets.items.map((item, index) => {
                  const expires = formatResetExpiryDate(item.expiresAt);
                  return (
                    <li
                      key={item.id}
                      className={cn(
                        "grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 py-1",
                        plan.engine === "codex" &&
                          available > 0 &&
                          resetExpiresSoon(item.expiresAt, now)
                          ? "text-primary"
                          : "text-muted-foreground"
                      )}
                    >
                      <span className="min-w-0 break-words">
                        {item.title}
                        {index === 0 ? " · next" : ""}
                      </span>
                      <span className="whitespace-nowrap tabular-nums">
                        {expires
                          ? expires
                          : item.expiresAt == null
                            ? "no expiry"
                            : "expiry unknown"}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
          {outcome ? (
            <p
              className="text-body-md"
              role="status"
              data-testid="usage-codex-reset-outcome"
            >
              {outcome}
            </p>
          ) : null}
        </DialogBody>
        {consume.error ? (
          <Alert title="Couldn’t use the reset." error={consume.error} />
        ) : null}
        <DialogFooter>
          <DialogCancel onClick={close}>
            {outcome ? "Done" : "Cancel"}
          </DialogCancel>
          {outcome ? null : (
            <Button
              type="button"
              variant="primary"
              onClick={() => consume.mutate()}
              pending={consume.isPending}
              data-testid="usage-codex-reset-confirm"
            >
              Use a reset
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PlanWindowRow({
  window,
  now,
}: {
  window: PlanWindow;
  now: number;
}): JSX.Element {
  const resets = resetsIn(window.resetsAt, now);
  const percent = remainingPercent(window.usedPercent);
  return (
    <div className="space-y-1">
      {/* The percentage stands alone at the right; the reset sits, muted, by the label. */}
      <div className="flex items-baseline justify-between gap-2">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 whitespace-nowrap">{window.label}</span>
          {resets ? (
            <span className="truncate text-label-sm text-faint">
              resets {resets}
            </span>
          ) : null}
        </span>
        <span className="shrink-0 tabular-nums text-foreground">
          {percent === null ? "not reported yet" : `${percent}% left`}
        </span>
      </div>
      <Bar
        percent={percent}
        usedPercent={window.usedPercent}
        label={window.label}
        severity={window.severity}
      />
    </div>
  );
}
