/**
 * The composer's agent controls: model and effort in the box, the runner
 * beside the recipients. All share one quiet shape (see `QUIET`).
 */
import { agentConfigError, runnerError } from "@/lib/runner-error";
import { Server, Zap } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { AgentConfigOption } from "@dispatch/shared";

import { EngineGlyph } from "@/components/app/agent-type-icon";
import { EffortLevels, Meter } from "@/components/app/effort-picker";
import { type Agent } from "@/components/app/types";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/ui/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Sheet, SheetHeader } from "@/components/ui/sheet";
import { Hint } from "@/components/ui/tooltip";
import { useTouchPhone } from "@/hooks/use-coarse-pointer";
import {
  agentModelLabel,
  useAgentModelCatalogData,
} from "@/hooks/use-agent-model-catalog";
import { useAgentConfig, useSetAgentConfig } from "@/hooks/use-agent-usage";
import { useRunners } from "@/hooks/use-runners";
import { cn } from "@/lib/utils";

import {
  choiceName,
  pickableOptions,
  speedOptions,
} from "./composer-meta-format";

const NEXT_TURN = "Applies from the next turn of this session.";
const NOT_RUNNING = "Start the agent to change its model";

/** Every agent control: muted, filled only on hover or press. */
export const QUIET =
  "text-muted-foreground hover:bg-surface-hover hover:text-foreground disabled:pointer-events-auto";

function useAgentControls(agentId: string, agent: Agent, active: boolean) {
  const catalog = useAgentModelCatalogData();
  const config = useAgentConfig(agentId, active);
  const setConfig = useSetAgentConfig(agentId);
  const data = config.data;
  const advertised = data?.options ?? [];
  const options = pickableOptions(advertised);
  const running = data?.running ?? false;
  const speed = speedOptions(advertised);
  const speedChange = advertised.some(
    (o) => o.category === "speed" && o.id === setConfig.variables?.configId
  );
  const speedRejected =
    speedChange &&
    setConfig.data &&
    !setConfig.data.options.some(
      (o) =>
        o.id === setConfig.variables?.configId &&
        o.currentValue === setConfig.variables?.value
    );
  const model = options.find((o) => o.category === "model" || o.id === "model");
  const effort = options.find((o) => o !== model);
  // Before the session reports its options, the agent's own record names the
  // model; a blank name from either source still shows a name.
  const label =
    choiceName(model)?.trim() ||
    (agent.model ? agentModelLabel(catalog, agent.type, agent.model) : "") ||
    "Default model";
  // An engine that groups its models ("Gemini 4" › "Hydrogen") gives a short
  // name for free: the name within its group. Ungrouped names stay whole.
  const current = model?.choices.find((c) => c.value === model.currentValue);
  const shortLabel =
    current?.group &&
    current.name.trim() &&
    !current.name.startsWith(current.group)
      ? current.name.trim()
      : label;
  const levels = effort?.choices.filter((c) => c.value !== "default") ?? [];
  const level = levels.findIndex((c) => c.value === effort?.currentValue);
  // An engine that offers "default" lets the user hand the choice back to it.
  const defaultChoice = effort?.choices.find((c) => c.value === "default");
  return {
    engine: agent.type ?? null,
    model,
    speed,
    effort,
    levels,
    level,
    defaultChoice,
    effortName: effort ? (levels[level]?.name ?? "Default") : null,
    label,
    shortLabel,
    running,
    pending: setConfig.isPending,
    error: speedRejected
      ? "Speed unavailable for this model or plan"
      : setConfig.error
        ? agentConfigError(setConfig.error, speedChange)
        : undefined,
    reset: () => setConfig.reset(),
    // A failed change shows through `error`; nothing else awaits it.
    apply: async (configId: string, value: string) => {
      await setConfig.mutateAsync({ configId, value }).catch((error) => {
        runnerError(error);
      });
    },
  };
}

type Controls = ReturnType<typeof useAgentControls>;

function useAgentRunner(agent: Agent) {
  const { data: runners } = useRunners({ enabled: false });
  if (!runners || runners.length < 2) return null;
  const runner = runners.find((entry) => entry.id === agent.runnerId);
  if (!runner) return null;
  return {
    id: runner.id,
    name: runner.name,
    status: runner.status ?? "pending",
  };
}

type AgentRunner = NonNullable<ReturnType<typeof useAgentRunner>>;

const STATUS_DOT: Record<string, string> = {
  online: "bg-status-working",
  pending: "bg-status-waiting",
};

function RunnerMark({ runner }: { runner: AgentRunner }): JSX.Element {
  return (
    <span className="relative inline-flex shrink-0" aria-hidden="true">
      <Server className="size-3.5" />
      <span
        data-testid="agent-runner-dot"
        className={cn(
          "absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full ring-2 ring-background",
          STATUS_DOT[runner.status] ?? "bg-danger"
        )}
      />
    </span>
  );
}

function runnerLabel(runner: AgentRunner): string {
  return `Runner ${runner.name}, ${runner.status === "pending" ? "waiting" : runner.status}`;
}

function runnerHref(runner: AgentRunner): string {
  return `/settings/runners?${new URLSearchParams({ runner: runner.id })}`;
}

/** Bars and level name; empty bars when the model has no levels. */
function EffortMark({ controls }: { controls: Controls }): JSX.Element {
  const { effort } = controls;
  return (
    <span
      className="flex shrink-0 items-center gap-1"
      data-testid="composer-effort-chip"
    >
      <Meter
        index={effort ? controls.level : -1}
        levels={effort ? controls.levels : undefined}
        size="md"
        mono
      />
      <span
        className={cn(
          "composer-effort-word max-md:hidden",
          !effort && "text-muted-foreground"
        )}
      >
        {controls.effortName ?? "Effort"}
      </span>
    </span>
  );
}

/** The model as a dropdown, each option with the engine's mark. */
function ModelSelect({ controls }: { controls: Controls }): JSX.Element | null {
  const { model, engine } = controls;
  if (!model)
    return (
      <p className="flex h-9 items-center gap-2 text-body-sm text-muted-foreground">
        <EngineGlyph type={engine} mono />
        <span className="min-w-0 truncate">
          {controls.label} can&apos;t be changed here
        </span>
      </p>
    );
  const nameOf = (choice: (typeof model.choices)[number]) =>
    choice.group && !choice.name.startsWith(choice.group)
      ? `${choice.group} ${choice.name}`
      : choice.name;
  return (
    <Select
      value={model.currentValue ?? undefined}
      disabled={controls.pending}
      onValueChange={(value) => void controls.apply(model.id, value)}
    >
      <SelectTrigger
        aria-label="Model"
        data-testid="composer-model-select"
        className="w-full"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent
        data-testid="composer-model-options"
        className="w-[var(--radix-select-trigger-width)]"
      >
        {model.choices.map((choice) => (
          <SelectItem
            key={choice.value}
            value={choice.value}
            className="min-w-0"
          >
            {/* The item text doesn't constrain its child, so cap the label
                to the list's width (less the check mark and padding). */}
            <span className="flex min-w-0 max-w-[calc(var(--radix-select-trigger-width)-3rem)] items-center gap-2">
              <EngineGlyph type={engine} mono />
              <span className="truncate">{nameOf(choice)}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function EffortSelect({
  controls,
  effort,
}: {
  controls: Controls;
  effort: AgentConfigOption;
}): JSX.Element {
  return (
    <SegmentedControl
      layout="grid"
      className="gap-1.5 p-1.5"
      aria-label="Effort level"
      value={effort.currentValue}
      disabled={controls.pending}
      onValueChange={(next) => {
        if (next) void controls.apply(effort.id, next);
      }}
    >
      {controls.defaultChoice ? (
        <SegmentedControlItem
          value={controls.defaultChoice.value}
          className="col-span-2"
          aria-label={controls.defaultChoice.name || "Default"}
        >
          <span className="max-w-full truncate">
            {controls.defaultChoice.name || "Default"}
          </span>
        </SegmentedControlItem>
      ) : null}
      <EffortLevels levels={controls.levels} size="md" mono />
    </SegmentedControl>
  );
}

function SpeedSelect({ controls }: { controls: Controls }) {
  if (!controls.speed) return null;
  const { active, fast, ultra } = controls.speed;
  // Claude appends its eligibility explanation to the description. Give
  // touch users the same information without relying on hover. The adapter
  // remains responsible for accepting a change.
  const explanation =
    fast?.id === "fast" && fast.currentValue === "off"
      ? fast.description?.split(" — ")[1]
      : undefined;
  return (
    <Section
      title="Speed"
      note={
        controls.engine === "claude"
          ? "Fast may cost extra"
          : "Higher speeds may use more quota"
      }
    >
      <div className="px-2">
        <SegmentedControl
          layout="fill"
          aria-label="Speed"
          value={active?.id ?? "standard"}
          disabled={controls.pending}
          onValueChange={(id) => {
            if (id === "standard") {
              if (active) void controls.apply(active.id, "off");
            } else void controls.apply(id, "on");
          }}
        >
          <SegmentedControlItem value="standard">Standard</SegmentedControlItem>
          {fast && (
            <SegmentedControlItem value={fast.id} hint={fast.description}>
              Fast
            </SegmentedControlItem>
          )}
          {ultra && (
            <SegmentedControlItem value={ultra.id} hint={ultra.description}>
              Ultrafast
            </SegmentedControlItem>
          )}
        </SegmentedControl>
      </div>
      {explanation && (
        <p className="px-2 text-label-sm text-muted-foreground">
          Fast mode {explanation}
        </p>
      )}
    </Section>
  );
}

function Section({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <section className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 px-2 text-muted-foreground">
        <h3 className="text-label-sm font-medium">{title}</h3>
        {note && <span className="text-label-xs">{note}</span>}
      </div>
      {children}
    </section>
  );
}

function ModelSettings({ controls }: { controls: Controls }): JSX.Element {
  const { effort } = controls;
  const recommended = controls.levels.find((c) => c.recommended);
  return (
    <>
      <Section title="Model">
        <div className="px-2">
          <ModelSelect controls={controls} />
        </div>
      </Section>
      <Section
        title="Effort"
        note={recommended && `${recommended.name} recommended`}
      >
        <div className="px-2">
          {effort ? (
            <EffortSelect controls={controls} effort={effort} />
          ) : (
            <p className="flex h-9 items-center gap-2 text-body-sm text-muted-foreground">
              <Meter index={-1} size="md" mono />
              {controls.label} has no effort levels
            </p>
          )}
        </div>
      </Section>
      <SpeedSelect controls={controls} />
      <div className="space-y-1.5">
        <p role="status" className="px-2 text-label-sm text-muted-foreground">
          {controls.pending ? "Applying…" : NEXT_TURN}
        </p>
        {controls.error ? (
          <p role="alert" className="px-2 text-label-sm text-danger">
            {controls.error}
          </p>
        ) : null}
      </div>
    </>
  );
}

/** A popover on desktop, a bottom sheet on a phone; one trigger either way. */
function Panel({
  title,
  trigger,
  children,
  testId,
  align = "start",
  width = "w-80",
  onOpenChange,
}: {
  title: string;
  trigger: (
    openSheet: () => void,
    phone: boolean,
    open: boolean
  ) => JSX.Element;
  children: ReactNode;
  testId: string;
  align?: "start" | "end";
  width?: string;
  onOpenChange?: (open: boolean) => void;
}): JSX.Element {
  const phone = useTouchPhone();
  const [open, setOpen] = useState(false);
  const change = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };
  if (phone)
    return (
      <>
        {trigger(() => change(true), true, open)}
        <Sheet
          open={open}
          onOpenChange={change}
          side="bottom"
          keepMounted={false}
          label={title}
          data-testid={testId}
        >
          <SheetHeader title={title} onClose={() => change(false)} />
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-2 pb-safe-2">
            {children}
          </div>
        </Sheet>
      </>
    );
  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger asChild>{trigger(() => {}, false, open)}</PopoverTrigger>
      <PopoverContent
        align={align}
        side="top"
        collisionPadding={12}
        className={cn(
          "max-h-[75vh] max-w-[calc(100vw-1.5rem)] space-y-4 overflow-y-auto p-2",
          width
        )}
        data-testid={testId}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Model and effort inside the box, after attach and mention: muted text that
 * fills only on hover, so it never outweighs the input or Send.
 */
export function ComposerModelControl({
  agentId,
  agent,
  active,
}: {
  agentId: string;
  agent: Agent;
  active: boolean;
}): JSX.Element {
  const controls = useAgentControls(agentId, agent, active);
  return (
    <Panel
      title={controls.speed ? "Model, effort and speed" : "Model and effort"}
      testId="composer-model-picker"
      onOpenChange={(open) => {
        if (!open) controls.reset();
      }}
      trigger={(openSheet, phone, open) => (
        <Hint label={controls.running ? controls.label : NOT_RUNNING}>
          <Button
            type="button"
            variant="ghost"
            size="pill"
            disabled={!controls.running}
            onClick={phone ? openSheet : undefined}
            // The phone sheet is portalled; an open trigger keeps the collapsed
            // mobile footer (and so this chip, for focus return) on screen.
            {...(phone && {
              "data-state": open ? "open" : "closed",
              "aria-haspopup": "dialog" as const,
              "aria-expanded": open,
            })}
            aria-label={`Model ${controls.label}, effort ${controls.effortName ?? "not available"}${controls.speed?.active ? ", " + controls.speed.active.name : ""}`}
            aria-description={controls.running ? undefined : NOT_RUNNING}
            data-testid="composer-model-chip"
            className={cn(QUIET, "min-w-0 max-w-full shrink")}
          >
            <EngineGlyph type={controls.engine} mono />
            <span className="min-w-0 truncate">{controls.shortLabel}</span>
            <EffortMark controls={controls} />
            {controls.speed?.active && (
              <Zap className="size-3.5 shrink-0" aria-hidden />
            )}
          </Button>
        </Hint>
      )}
    >
      <ModelSettings controls={controls} />
    </Panel>
  );
}

/** The runner the agent is on, with its status as the mark's dot. */
export function RunnerStatus({ agent }: { agent: Agent }): JSX.Element | null {
  const runner = useAgentRunner(agent);
  if (!runner) return null;
  return (
    <Button
      asChild
      variant="ghost"
      size="pill"
      className={cn(QUIET, "min-w-6 shrink-[1000000]")}
    >
      <Link
        to={runnerHref(runner)}
        aria-label={runnerLabel(runner)}
        title={runnerLabel(runner)}
        data-testid="agent-runner-link"
      >
        {/* Name, then the mark, so the mark and its status dot always sit
            at the row's right edge. Phones show only the mark; the name is
            in the label and the tooltip. */}
        <span className="min-w-0 truncate max-md:hidden">{runner.name}</span>
        <RunnerMark runner={runner} />
      </Link>
    </Button>
  );
}
