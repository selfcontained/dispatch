import { runnerError } from "@/lib/runner-error";
import { RUNNER_ENGINES } from "@dispatch/shared";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Ellipsis, Loader2 } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { AgentTypeIcon } from "@/components/app/agent-type-icon";
import type { Agent } from "@/components/app/types";
import {
  ActionFeedbackBar,
  ActionFeedbackRetry,
  ActionFeedbackStatus,
  useActionFeedback,
} from "@/components/ui/action-feedback";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogForm,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusDot } from "@/components/ui/status-dot";
import { agentListQuery } from "@/hooks/use-agents";
import { useEngineActionEvent } from "@/hooks/use-engine-action";
import { useEnginesRefreshAfterUpdate } from "@/hooks/use-runner-engines";
import {
  useRunnerMutations,
  useWantedBuildRefresh,
  type Runner,
} from "@/hooks/use-runners";
import { formatRelativeTime } from "@/lib/format";
import { runnerUpdatePresentation } from "@/lib/runner-update-state";
import {
  engineOperationFeedback,
  runnerEngineScope,
  useRunnerEngines,
  useStartEngineOperation,
} from "./engine-data";
import { RunnerGitHub } from "./runner-github";
import { RunnerSoftware } from "./runner-software";
import {
  BackLink,
  OPENED_FROM_PARENT,
  Group,
  Meter,
  Row,
  RowList,
  RunnerLabels,
  sharedName,
  TONE_TEXT,
} from "./parts";
import { RunnerIcon } from "./runner-list";
import { summarizeEngine, type EngineView } from "./summary";
import { useRunnerHref } from "./use-runner-href";

const STATUS = {
  online: { label: "Online", tone: "success" },
  offline: { label: "Offline", tone: "neutral" },
  pending: { label: "Waiting to pair", tone: "warning" },
  revoked: { label: "Revoked", tone: "danger" },
} as const;

type RemovedHandler = (command: string, name: string) => void;

export function RunnerDetail({
  runner,
  onRemoved,
}: {
  runner: Runner;
  onRemoved?: RemovedHandler;
}): JSX.Element {
  const href = useRunnerHref();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [runner.id]);
  useWantedBuildRefresh(runner);
  useEnginesRefreshAfterUpdate(runner.id, Boolean(runner.update?.attempt));
  const updateState = runnerUpdatePresentation(runner);
  const status = updateState
    ? { label: updateState.badge, tone: updateState.tone }
    : runner.status
      ? STATUS[runner.status]
      : undefined;

  return (
    <div className="min-w-0 space-y-6" data-testid="runner-detail">
      <div className="space-y-3">
        <BackLink to={href({ runner: null, engine: null, signin: null })}>
          Runners
        </BackLink>
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <RunnerIcon id={runner.id} />
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <h2
                  id="runner-settings-heading"
                  ref={heading}
                  tabIndex={-1}
                  className="min-w-0 break-words text-heading-lg focus:outline-none"
                >
                  <span style={sharedName("runner-name", runner.id)}>
                    {runner.name}
                  </span>
                </h2>
                {status && (
                  <Badge
                    tone={status.tone}
                    dot
                    style={sharedName("runner-status", runner.id)}
                    data-testid={`runner-status-${runner.id}`}
                  >
                    {status.label}
                  </Badge>
                )}
                <RunnerLabels runner={runner} />
              </div>
              <p
                className="min-h-5 text-body-sm text-muted-foreground"
                data-testid={
                  updateState ? `runner-update-reason-${runner.id}` : undefined
                }
              >
                {updateState
                  ? updateState.line
                  : runner.healthReceivedAt &&
                    `${runner.status === "online" ? "Last report" : "Last seen"} ${formatRelativeTime(runner.healthReceivedAt)}`}
              </p>
            </div>
          </div>
          <RunnerMenu runner={runner} onRemoved={onRemoved} />
        </div>
      </div>

      {runner.status === "pending" ? (
        <RowList>
          <Row
            title="Finishing pairing"
            meta={
              <span className="flex items-center gap-1.5">
                <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                {runner.name} shows here once it reports in
              </span>
            }
          />
        </RowList>
      ) : (
        <div className="space-y-8">
          <EnginesGroup runner={runner} />
          <RunnerGitHub runner={runner} />
          <RunnerSoftware runner={runner} />
          <ActivityGroup runner={runner} />
        </div>
      )}
    </div>
  );
}

// ---- Engines --------------------------------------------------------------

function EnginesGroup({ runner }: { runner: Runner }) {
  const { engines, loading, error, live, refetch } = useRunnerEngines(runner);
  return (
    <Group title="Engines" id="engines">
      {loading ? (
        // As many rows as last reported, each the height of an engine row.
        <RowList aria-busy="true">
          {Array.from(
            { length: runner.engines?.length || RUNNER_ENGINES.length },
            (_, index) => (
              <div
                key={index}
                className="flex min-h-14 items-center gap-3 px-3 py-2.5"
              >
                <Skeleton className="size-9 rounded-lg" />
                <div className="flex-1">
                  <div className="flex h-5 items-center">
                    <Skeleton className="h-4 w-28" />
                  </div>
                  <div className="mt-0.5 flex h-4 items-center">
                    <Skeleton className="h-3 w-40" />
                  </div>
                </div>
              </div>
            )
          )}
        </RowList>
      ) : error ? (
        <RowList>
          <Row
            title="Couldn’t load engines"
            meta={runnerError(error)}
            metaTone="danger"
            trailing={
              <Button size="sm" variant="secondary" onClick={refetch}>
                Try again
              </Button>
            }
          />
        </RowList>
      ) : engines.length === 0 ? (
        <RowList>
          <Row
            title={live ? "No engines reported" : "Engines show here"}
            meta={live ? undefined : `once ${runner.name} reports in`}
          />
        </RowList>
      ) : (
        <RowList data-testid="runner-engines">
          {engines.map((engine) => (
            <EngineRow
              key={engine.id}
              runner={runner}
              engine={engine}
              live={live}
            />
          ))}
        </RowList>
      )}
    </Group>
  );
}

function EngineRow({
  runner,
  engine,
  live,
}: {
  runner: Runner;
  engine: EngineView;
  live: boolean;
}) {
  const href = useRunnerHref();
  const navigate = useNavigate();
  const start = useStartEngineOperation(runnerEngineScope(runner));
  const liveEvent = useEngineActionEvent(runner.id, engine.id, "engine");
  const summary = summarizeEngine(engine);
  const operation = engine.status?.update?.operation;
  const { server, serverVersion } = engineOperationFeedback(engine, liveEvent);
  const feedback = useActionFeedback({
    server,
    holdPendingUntilServer: true,
    serverVersion,
    formatError: (error) => runnerError(error),
  });
  // Offline, the last-known action stays in place, disabled.
  const action = summary.action;
  const run = (type: "install" | "update") => {
    void feedback.run(() => start.mutateAsync({ type, engine: engine.id }), {
      pendingLabel:
        type === "install" ? "Starting install…" : "Starting update…",
      step: 0,
      totalSteps: 4,
      retryLabel: "Try again",
    });
  };

  const trailing = feedback.isBusy ? (
    <div className="w-24">
      <ActionFeedbackBar
        state={feedback.state}
        label={`${engine.label}: ${
          feedback.state.phase === "pending" ||
          feedback.state.phase === "progress"
            ? feedback.state.label
            : "working"
        }`}
      />
    </div>
  ) : feedback.state.phase === "failed" && feedback.state.onRetry ? (
    <ActionFeedbackRetry
      state={feedback.state}
      disabled={!live}
      testId={`runner-engine-${engine.id}-retry`}
    />
  ) : action === "sign-in" ? (
    <Button
      size="sm"
      variant="primary"
      disabled={!live}
      onClick={() =>
        navigate(href({ engine: engine.id, signin: "1" }), {
          viewTransition: true,
          state: OPENED_FROM_PARENT,
        })
      }
    >
      Sign in
    </Button>
  ) : action === "install" || action === "update" || action === "retry" ? (
    <Button
      size="sm"
      variant={action === "retry" ? "primary" : "secondary"}
      disabled={!live}
      onClick={() =>
        run(
          action === "retry"
            ? (operation?.action ?? (engine.installed ? "update" : "install"))
            : action
        )
      }
      data-testid={`runner-engine-${engine.id}-${action}`}
    >
      {action === "install"
        ? "Install"
        : action === "update"
          ? "Update"
          : "Try again"}
    </Button>
  ) : null;

  const showFeedbackStatus = feedback.state.phase !== "idle";

  return (
    <Row
      data-testid={`runner-engine-${engine.id}`}
      icon={
        <span style={sharedName("engine-icon", engine.id)}>
          <AgentTypeIcon
            type={engine.id}
            className="size-9 rounded-lg [&_svg]:size-5"
          />
        </span>
      }
      title={
        <span style={sharedName("engine-name", engine.id)}>{engine.label}</span>
      }
      label={engine.label}
      to={href({ engine: engine.id, signin: null })}
      viewTransition
      linkId={`engine-select-${encodeURIComponent(engine.id)}`}
      meta={
        showFeedbackStatus ? (
          <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            {engine.installed && engine.version && !feedback.isBusy && (
              <span className="text-muted-foreground">{engine.version} ·</span>
            )}
            <ActionFeedbackStatus state={feedback.state} />
            {feedback.state.phase === "done" && action === "sign-in" && (
              <span className={TONE_TEXT[summary.tone]}>· {summary.text}</span>
            )}
          </span>
        ) : (
          <>
            {engine.installed && engine.version && (
              <span className="text-muted-foreground">
                {engine.version}
                {summary.text && " · "}
              </span>
            )}
            <span className={TONE_TEXT[summary.tone]}>{summary.text}</span>
          </>
        )
      }
      trailing={trailing}
    />
  );
}

// ---- Activity -------------------------------------------------------------

const gib = (bytes: number) => bytes / 1024 ** 3;

const ACTIVITY: Record<
  NonNullable<Agent["activity"]>,
  { label: string; tone: "working" | "waiting" | "idle" | "blocked" }
> = {
  starting: { label: "Starting", tone: "waiting" },
  working: { label: "Working", tone: "working" },
  waiting: { label: "Waiting for you", tone: "waiting" },
  idle: { label: "Idle", tone: "idle" },
  blocked: { label: "Blocked", tone: "blocked" },
  stopped: { label: "Stopped", tone: "idle" },
};

function ActivityGroup({ runner }: { runner: Runner }) {
  const health = runner.status === "online" ? runner.health : undefined;
  const agents = useQuery({
    ...agentListQuery,
    select: (all: Agent[]) =>
      all.filter(
        (agent) => agent.runnerId === runner.id && agent.activity !== "stopped"
      ),
  });
  const list = agents.data ?? [];
  return (
    <Group title="Activity" id="activity">
      <RowList>
        {health && (
          <div className="grid grid-cols-1 gap-4 px-3 py-3 text-body-sm sm:grid-cols-2">
            <div className="space-y-1.5">
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">CPU</span>
                <span>
                  {health.cpuPercent === null ? "—" : `${health.cpuPercent}%`}
                </span>
              </div>
              <Meter
                value={health.cpuPercent ?? 0}
                tone={(health.cpuPercent ?? 0) > 85 ? "warning" : "primary"}
                label="CPU"
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">Memory</span>
                <span className="whitespace-nowrap">
                  {gib(health.memoryUsed).toFixed(1)} of{" "}
                  {gib(health.memoryTotal).toFixed(1)} GiB
                </span>
              </div>
              <Meter
                value={(health.memoryUsed / health.memoryTotal) * 100}
                label="Memory"
              />
            </div>
          </div>
        )}
        {list.length === 0 ? (
          <Row
            title="No agents"
            meta={`Nothing is running on ${runner.name}`}
          />
        ) : (
          list.map((agent) => (
            <Row
              key={agent.id}
              icon={
                <AgentTypeIcon
                  type={agent.type}
                  className="size-7 rounded-md [&_svg]:size-4"
                />
              }
              title={agent.name}
              to={`/agents/${encodeURIComponent(agent.id)}`}
              meta={
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot
                    size="sm"
                    tone={ACTIVITY[agent.activity ?? "idle"].tone}
                  />
                  {ACTIVITY[agent.activity ?? "idle"].label}
                </span>
              }
            />
          ))
        )}
      </RowList>
    </Group>
  );
}

// ---- Management -----------------------------------------------------------

function RunnerMenu({
  runner,
  onRemoved,
}: {
  runner: Runner;
  onRemoved?: RemovedHandler;
}) {
  const actions = [
    ...(runner.capabilities.rename ? ["rename"] : []),
    ...(runner.capabilities.revoke ? ["revoke"] : []),
  ];
  const [renaming, setRenaming] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [name, setName] = useState(runner.name);
  const { rename, revoke } = useRunnerMutations();
  const href = useRunnerHref();
  const navigate = useNavigate();
  if (actions.length === 0) return null;
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <IconButton
            label={`${runner.name} actions`}
            data-testid={`runner-actions-${runner.id}`}
          >
            <Ellipsis aria-hidden="true" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {actions.includes("rename") && (
            <DropdownMenuItem
              onSelect={() => {
                setName(runner.name);
                rename.reset();
                setRenaming(true);
              }}
            >
              Rename…
            </DropdownMenuItem>
          )}
          {actions.includes("revoke") && (
            <DropdownMenuItem
              className="text-danger"
              data-testid={`runner-revoke-${runner.id}`}
              onSelect={() => setRevoking(true)}
            >
              Revoke connection…
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={renaming} onOpenChange={setRenaming}>
        <DialogContent size="sm">
          <DialogForm
            onSubmit={(event) => {
              event.preventDefault();
              const next = name.trim();
              if (!next || next === runner.name) return setRenaming(false);
              rename.mutate(
                { id: runner.id, name: next },
                { onSuccess: () => setRenaming(false) }
              );
            }}
          >
            <DialogHeader>
              <DialogTitle>Rename {runner.name}</DialogTitle>
            </DialogHeader>
            <DialogBody className="space-y-2">
              <Input
                aria-label="Runner name"
                value={name}
                maxLength={64}
                onChange={(event) => setName(event.target.value)}
                autoFocus
              />
              {rename.isError && (
                <p role="alert" className="text-body-sm text-danger">
                  {runnerError(rename.error)}
                </p>
              )}
            </DialogBody>
            <DialogFooter>
              <DialogCancel />
              <Button
                type="submit"
                variant="primary"
                disabled={!name.trim()}
                pending={rename.isPending}
              >
                Rename
              </Button>
            </DialogFooter>
          </DialogForm>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={revoking}
        onOpenChange={setRevoking}
        title={`Revoke access for ${runner.name}?`}
        description="This disconnects the runner and blocks new sessions on it. To reconnect it, pair it again."
        confirmLabel="Revoke access"
        errorTitle="Couldn’t revoke access."
        tone="danger"
        confirmTestId={`runner-revoke-confirm-${runner.id}`}
        onConfirm={async () => {
          const result = await revoke.mutateAsync(runner.id);
          onRemoved?.(result.uninstallCommand, runner.name);
          navigate(href({ runner: null, engine: null, signin: null }));
        }}
      />
    </>
  );
}
