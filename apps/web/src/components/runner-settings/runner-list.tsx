import { runnerError } from "@/lib/runner-error";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Server } from "lucide-react";

import { RunnerPairingRequests } from "@/components/app/runner-onboarding";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { StatusDot } from "@/components/ui/status-dot";
import { runnersQueryKey, type Runner } from "@/hooks/use-runners";
import { api } from "@/lib/api";
import { formatRelativeTime } from "@/lib/format";
import { runnerUpdatePresentation } from "@/lib/runner-update-state";
import {
  Row,
  RowList,
  RunnerLabels,
  runnerLabels,
  sharedName,
  TONE_TEXT,
} from "./parts";
import { runnerAttention } from "./summary";
import { useRunnerHref } from "./use-runner-href";

export function RunnerList({ runners }: { runners: Runner[] }): JSX.Element {
  const href = useRunnerHref();
  const roster = runners.filter((runner) => runner.status !== "revoked");
  const revoked = runners.filter((runner) => runner.status === "revoked");
  return (
    <div className="space-y-8" data-testid="runner-list">
      <RunnerPairingRequests />
      {roster.length === 0 ? (
        <p className="text-body-md text-muted-foreground">
          No connected runners.
        </p>
      ) : (
        <RowList data-testid="runner-rows">
          {roster.map((runner) => (
            <RunnerRow
              key={runner.id}
              runner={runner}
              to={href({ runner: runner.id, engine: null, signin: null })}
            />
          ))}
        </RowList>
      )}
      {revoked.length > 0 && <RevokedRunners runners={revoked} />}
    </div>
  );
}

const STATUS_TONE = {
  online: "working",
  pending: "waiting",
  offline: "idle",
  revoked: "blocked",
} as const;

const STATUS_LABEL = {
  online: "Online",
  offline: "Offline",
  pending: "Waiting to pair",
  revoked: "Revoked",
} as const;

/** What follows the status word in a runner's row. */
export function runnerStatusDetail(runner: Runner): string {
  if (runner.status === "online") {
    const health = runner.health;
    if (!health) return "";
    if (health.working > 0) return `${health.working} working`;
    return health.sessions === 0
      ? "idle"
      : `${health.sessions} ${health.sessions === 1 ? "agent" : "agents"}`;
  }
  if (
    (runner.status === "offline" || runner.status === "revoked") &&
    runner.healthReceivedAt
  )
    return `last seen ${formatRelativeTime(runner.healthReceivedAt)}`;
  return "";
}

function RunnerStatus({ runner }: { runner: Runner }) {
  const detail = runnerStatusDetail(runner);
  return (
    <>
      {/* Shared with the detail header's status badge. */}
      <span
        className="inline-flex items-center gap-1.5"
        style={sharedName("runner-status", runner.id)}
      >
        {runner.status && (
          <StatusDot size="sm" tone={STATUS_TONE[runner.status]} />
        )}
        <span data-testid={`runner-status-${runner.id}`}>
          {runner.status ? STATUS_LABEL[runner.status] : ""}
        </span>
      </span>
      {detail && ` · ${detail}`}
    </>
  );
}

function RunnerRow({ runner, to }: { runner: Runner; to: string }) {
  const updateState = runnerUpdatePresentation(runner);
  const attention = runnerAttention(runner);
  const top = attention[0];
  return (
    <Row
      data-testid={`runner-${runner.id}`}
      data-status={runner.status}
      icon={<RunnerIcon id={runner.id} />}
      keepTrailingInline={Boolean(updateState)}
      title={
        <span className="inline-flex max-w-full items-center gap-1.5 align-top">
          <span
            className="min-w-0 truncate"
            style={sharedName("runner-name", runner.id)}
          >
            {runner.name}
          </span>
          <RunnerLabels runner={runner} />
        </span>
      }
      label={[runner.name, updateState?.badge, ...runnerLabels(runner)]
        .filter(Boolean)
        .join(", ")}
      to={to}
      viewTransition
      linkId={`runner-select-${encodeURIComponent(runner.id)}`}
      linkTestId={`runner-select-${runner.id}`}
      meta={
        updateState ? (
          <span
            className="block truncate"
            title={updateState.line}
            data-testid={`runner-update-reason-${runner.id}`}
          >
            {updateState.line}
          </span>
        ) : (
          <RunnerStatus runner={runner} />
        )
      }
      trailing={
        updateState ? (
          <Badge
            size="sm"
            tone={updateState.tone}
            dot
            className="pointer-events-none"
            style={sharedName("runner-status", runner.id)}
            data-testid={`runner-status-${runner.id}`}
          >
            {updateState.badge}
          </Badge>
        ) : top ? (
          <span
            className="flex max-w-[16rem] items-center gap-1.5 text-body-sm"
            data-testid={`runner-attention-${runner.id}`}
          >
            <span className={`${TONE_TEXT[top.tone]} truncate`}>
              {top.text}
            </span>
            {attention.length > 1 && (
              <Badge size="sm" tone="neutral">
                +{attention.length - 1}
              </Badge>
            )}
          </span>
        ) : null
      }
    />
  );
}

function RevokedRunners({ runners }: { runners: Runner[] }) {
  const queryClient = useQueryClient();
  const clear = useMutation({
    mutationFn: (ids: string[]) =>
      api<{ cleared: number }>("/api/runners/revoked/clear", {
        method: "POST",
        body: JSON.stringify({ ids }),
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: runnersQueryKey }),
  });
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-sm text-body-md text-muted-foreground hover:text-foreground focus-ring">
        <ChevronRight
          className="size-3.5 transition-transform group-data-[state=open]:rotate-90"
          aria-hidden="true"
        />
        Revoked runners ({runners.length})
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 pt-2">
        <RowList>
          {runners.map((runner) => (
            <Row
              key={runner.id}
              data-testid={`runner-${runner.id}`}
              data-status="revoked"
              title={runner.name}
              meta={<RunnerStatus runner={runner} />}
            />
          ))}
        </RowList>
        <div className="flex min-h-8 flex-wrap items-center gap-3">
          <Button
            size="sm"
            variant="secondary"
            pending={clear.isPending}
            onClick={() => clear.mutate(runners.map((runner) => runner.id))}
          >
            Clear revoked runners
          </Button>
          {clear.isError && (
            <p role="alert" className="text-body-sm text-danger">
              {runnerError(clear.error)}
            </p>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The runner's mark; shared with its detail page's header. */
export function RunnerIcon({ id }: { id: string }): JSX.Element {
  return (
    <span
      className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-subtle"
      style={sharedName("runner-icon", id)}
    >
      <Server className="size-4 text-muted-foreground" aria-hidden="true" />
    </span>
  );
}
