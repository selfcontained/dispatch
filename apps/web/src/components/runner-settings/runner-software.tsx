import { runnerError } from "@/lib/runner-error";
import { ChevronRight } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { useEffect, useState } from "react";

import {
  RunnerCommand,
  RunnerDownloadsBlocked,
} from "@/components/app/runner-onboarding";
import {
  ActionFeedbackBar,
  ActionFeedbackRetry,
  ActionFeedbackStatus,
  useActionFeedback,
  type ActionFeedbackState,
} from "@/components/ui/action-feedback";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Switch } from "@/components/ui/switch";
import {
  useRunnerUpdatePolicy,
  useStartRunnerUpdate,
  type Runner,
} from "@/hooks/use-runners";
import { ApiError } from "@/lib/api";
import { formatRelativeTime } from "@/lib/format";
import { Group, Row, RowList, type Tone } from "./parts";
import { RUNNER_UPDATE_STEPS, runnerUpdateStep } from "./summary";
import {
  describeResult,
  maintenanceSteps,
  PHASES,
  SKIPPED,
  UpdateCommand,
  updatesItself,
} from "./update-text";

const LOG_COMMAND = "sudo cat /opt/dispatch-runner/last-maintenance.log";

export function RunnerSoftware({ runner }: { runner: Runner }): JSX.Element {
  if (runner.update?.mode === "with-dispatch") {
    return (
      <Group
        title="Runner software"
        id="software"
        data-testid="runner-software"
      >
        <RowList>
          <Row
            title={runner.health?.version ?? "Version not reported yet"}
            meta="Updates with Dispatch"
          />
        </RowList>
      </Group>
    );
  }
  return <EnrolledRunnerSoftware runner={runner} />;
}

function EnrolledRunnerSoftware({ runner }: { runner: Runner }): JSX.Element {
  const start = useStartRunnerUpdate(runner.id);
  const policy = useRunnerUpdatePolicy(runner.id);
  const [confirmNow, setConfirmNow] = useState(false);
  const draining = runner.update?.attempt?.phase === "draining";
  // The question is moot once the wait ends by itself.
  useEffect(() => {
    if (!draining) setConfirmNow(false);
  }, [draining]);
  const { attempt, available, result, previousBuildAgents } =
    runner.update ?? {};
  const software = runner.update?.software;
  const health = runner.health;
  const failure = health?.maintenanceFailure;
  const online = runner.status === "online";

  const count = attempt?.agents ?? 0;
  const agents = `${count} ${count === 1 ? "agent" : "agents"}`;
  const attemptPhaseText = attempt
    ? !online
      ? "Waiting for the runner to reconnect…"
      : attempt.phase === "draining"
        ? `Waiting on ${agents}`
        : attempt.phase === "interrupting"
          ? attempt.agents
            ? `Interrupting ${agents}`
            : "Interrupting agents…"
          : attempt.phase === "resuming"
            ? `Resuming ${agents}`
            : PHASES[attempt.phase]
    : null;

  const serverFeedback: ActionFeedbackState = attempt
    ? {
        phase: "progress",
        label: `${attempt.version ? `Updating to ${attempt.version}` : "Updating"} · ${attemptPhaseText}`,
        step: runnerUpdateStep(attempt.phase),
        totalSteps: RUNNER_UPDATE_STEPS,
      }
    : result?.state === "updated" && !available
      ? {
          phase: "done",
          label: describeResult(result, runner.automaticUpdates).title,
        }
      : { phase: "idle" };

  const feedback = useActionFeedback({
    server: serverFeedback,
    holdPendingUntilServer: true,
    serverVersion: `${attempt?.id ?? ""}:${attempt?.phase ?? ""}:${result?.state ?? ""}:${result?.version ?? ""}:${available?.version ?? ""}`,
    formatError: (error) => runnerError(error),
  });

  // A refusal is stale once an update is running or has landed.
  const error =
    (attempt && attempt.phase !== "draining") ||
    (!available && result?.state === "updated")
      ? null
      : start.error;
  const failed = result !== undefined && result.state !== "updated";

  const triggerUpdate = (action: "update" | "retry") => {
    void feedback.run(() => start.mutateAsync(action), {
      pendingLabel: available?.version
        ? `Starting update to ${available.version}…`
        : "Starting update…",
      step: 0,
      totalSteps: RUNNER_UPDATE_STEPS,
      retryLabel: "Try again",
    });
  };

  const triggerCancel = () => {
    if (!attempt) return;
    void feedback.run(
      () => start.mutateAsync({ action: "cancel", attemptId: attempt.id }),
      {
        pendingLabel: "Cancelling update…",
        retryLabel: "Try again",
      }
    );
  };

  const triggerForce = async () => {
    if (!attempt) return;
    let failedError: unknown = null;
    await feedback.run(
      async () => {
        try {
          return await start.mutateAsync({
            action: "force",
            attemptId: attempt.id,
          });
        } catch (err) {
          failedError = err;
          throw err;
        }
      },
      {
        pendingLabel: "Interrupting agents…",
        step: 0,
        totalSteps: RUNNER_UPDATE_STEPS,
      }
    );
    if (failedError) {
      feedback.reset();
      throw failedError;
    }
  };

  let meta: React.ReactNode = software?.upToDate ? "Up to date" : null;
  let metaTone: Tone = "neutral";
  let trailing: React.ReactNode = null;
  const notes: string[] = [];

  if (feedback.state.phase === "pending") {
    meta = <ActionFeedbackStatus state={feedback.state} />;
    metaTone = "info";
    trailing = (
      <div className="w-24">
        <ActionFeedbackBar state={feedback.state} label="Runner update" />
      </div>
    );
  } else if (attempt) {
    meta = <ActionFeedbackStatus state={serverFeedback} />;
    metaTone = "info";
    trailing =
      attempt.phase === "draining" ? (
        <>
          <Button
            size="sm"
            variant="ghost"
            disabled={start.isPending}
            onClick={triggerCancel}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={start.isPending}
            onClick={() => setConfirmNow(true)}
          >
            Update now
          </Button>
        </>
      ) : (
        <div className="w-24">
          <ActionFeedbackBar state={serverFeedback} label="Runner update" />
        </div>
      );
    if (
      attempt.held &&
      !["draining", "interrupting", "resuming"].includes(attempt.phase)
    )
      notes.push("New work waits until the update finishes.");
  } else if (error && feedback.state.phase === "failed") {
    meta = <ActionFeedbackStatus state={feedback.state} />;
    metaTone = "danger";
    trailing = (
      <ActionFeedbackRetry
        state={feedback.state}
        disabled={!online}
        testId={`runner-update-${runner.id}`}
      />
    );
  } else if (available && online) {
    // A failure above already names its own build.
    meta =
      failed && available.version === result.version
        ? null
        : `${available.version} available`;
    metaTone = "info";
    trailing = (
      <Button
        size="sm"
        variant={available.action === "retry" ? "primary" : "secondary"}
        onClick={() => triggerUpdate(available.action)}
        data-testid={`runner-update-${runner.id}`}
      >
        {available.action === "retry" ? "Try again" : "Update"}
      </Button>
    );
    if (available.action === "retry" && result?.reason !== "suppressed")
      notes.push("This build is blocked on this runner until you retry.");
  } else if (result?.state === "updated") {
    meta = (
      <ActionFeedbackStatus
        state={{
          phase: "done",
          label: describeResult(result, runner.automaticUpdates).title,
        }}
      />
    );
    metaTone = "success";
  } else if (software?.updateAvailable) {
    meta = `${software.version} available`;
    metaTone = "info";
  }
  if (
    !attempt &&
    runner.automaticUpdates &&
    available?.action === "update" &&
    result?.automaticSkipped
  )
    notes.push(SKIPPED);
  if (!attempt && previousBuildAgents)
    notes.push(
      `${previousBuildAgents} ${previousBuildAgents === 1 ? "agent" : "agents"} still on the previous build`
    );
  if (failure?.exitCode === 75 && !failed)
    notes.push("The last update waited because an agent was working.");

  const outcome =
    !attempt && failed ? describeResult(result, runner.automaticUpdates) : null;
  const needsCommand =
    (!attempt && result?.state === "needs_idle") ||
    (error instanceof ApiError &&
      ["no_artifact", "same_version", "unsupported"].includes(
        error.code ?? ""
      ));

  const manual =
    software?.updateAvailable && !updatesItself(runner)
      ? software.command
      : null;
  return (
    <Group title="Runner software" id="software" data-testid="runner-software">
      {!attempt && software?.updateAvailable && software.blocked && (
        <RunnerDownloadsBlocked blocked={software.blocked} />
      )}
      {outcome && (
        <Alert title={outcome.title} data-testid="runner-update-outcome">
          {outcome.detail && <p>{outcome.detail}</p>}
          {result?.state === "needs_idle" && <UpdateCommand />}
        </Alert>
      )}
      {failure && failure.exitCode !== 75 && (
        <Alert
          title={`Runner update failed · ${formatRelativeTime(failure.at)}`}
          data-testid="runner-maintenance-failure"
        >
          <div className="space-y-2">
            <p>
              It failed while {maintenanceSteps[failure.step]} (exit{" "}
              {failure.exitCode}). Read the updater’s log on {runner.name}:
            </p>
            <RunnerCommand value={LOG_COMMAND} label="Update log" />
          </div>
        </Alert>
      )}
      <RowList data-testid="runner-update">
        <Row
          title={
            health ? (
              <span>
                {health.version}
                {health.revision && (
                  <span className="ml-2 font-mono text-body-sm font-normal text-muted-foreground">
                    {health.revision.slice(0, 9)}
                  </span>
                )}
              </span>
            ) : (
              "Version not reported yet"
            )
          }
          meta={
            error && feedback.state.phase !== "failed" ? (
              <span role="alert">{runnerError(error)}</span>
            ) : (
              meta
            )
          }
          metaTone={error ? "danger" : metaTone}
          trailing={trailing}
        >
          {notes.length > 0 || manual || (needsCommand && !outcome) ? (
            <div className="space-y-2 text-body-sm text-muted-foreground">
              {notes.map((note) => (
                <p key={note}>{note}</p>
              ))}
              {needsCommand && !outcome && <UpdateCommand />}
              {manual && (
                <Collapsible>
                  <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-sm hover:text-foreground focus-ring">
                    <ChevronRight
                      className="size-3.5 transition-transform group-data-[state=open]:rotate-90"
                      aria-hidden="true"
                    />
                    Update it yourself
                  </CollapsibleTrigger>
                  <CollapsibleContent className="pt-2">
                    <RunnerCommand value={manual} label="Update" />
                  </CollapsibleContent>
                </Collapsible>
              )}
            </div>
          ) : null}
        </Row>
        {runner.status !== "revoked" &&
          runner.update?.mode !== "with-dispatch" &&
          runner.automaticUpdates !== undefined && (
            <label className="flex min-h-14 cursor-pointer items-center justify-between gap-3 px-3 py-2.5 hover:bg-surface-hover">
              <span className="min-w-0">
                <span className="block text-body-md font-medium">
                  Update automatically
                </span>
                <span
                  className={
                    policy.error
                      ? "block text-body-sm text-danger"
                      : "block text-body-sm text-muted-foreground"
                  }
                >
                  {policy.error
                    ? runnerError(policy.error)
                    : `Installs new builds when agents on ${runner.name} are idle`}
                </span>
              </span>
              <Switch
                checked={runner.automaticUpdates}
                disabled={policy.isPending}
                onCheckedChange={(automatic) => policy.mutate(automatic)}
              />
            </label>
          )}
      </RowList>
      <ConfirmDialog
        open={confirmNow}
        onOpenChange={setConfirmNow}
        title={`Update ${runner.name} now?`}
        description="Running turns are interrupted and resumed after the update. Any tool call in progress is lost."
        confirmLabel="Update now"
        errorTitle="Couldn’t start the update."
        tone="danger"
        onConfirm={triggerForce}
      />
    </Group>
  );
}
