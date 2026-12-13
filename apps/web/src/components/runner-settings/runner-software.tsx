import { runnerError } from "@/lib/runner-error";
import { useEffect, useState } from "react";

import {
  RunnerCommand,
  RunnerDownloadsBlocked,
} from "@/components/app/runner-onboarding";
import {
  ActionBar,
  ActionButton,
  ActionDetails,
  ActionLine,
  useActionFeedback,
  type ActionFeedbackState,
} from "@/components/ui/action-feedback";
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
            keepTrailingInline
            title={runner.health?.version ?? "Version not reported yet"}
            meta={<ActionLine rest="Updates with Dispatch" />}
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
  const attemptPhaseLabel = attempt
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

  const step = attempt ? runnerUpdateStep(attempt.phase) : null;
  const attemptPhaseText =
    attemptPhaseLabel && step != null
      ? `Step ${step + 1} of ${RUNNER_UPDATE_STEPS} · ${attemptPhaseLabel}`
      : attemptPhaseLabel;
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
      // The request settles after the runner list is refetched, and the
      // same failure twice changes nothing a hold could wait for.
      holdPendingUntilServer: false,
    });
  };

  const triggerCancel = () => {
    if (!attempt) return;
    void feedback.run(
      () => start.mutateAsync({ action: "cancel", attemptId: attempt.id }),
      {
        pendingLabel: "Cancelling update…",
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

  const outcome =
    !attempt && failed ? describeResult(result, runner.automaticUpdates) : null;
  const maintenanceFailed = Boolean(failure && failure.exitCode !== 75);
  const refusal = error ? runnerError(error) : null;
  const busy = feedback.state.phase === "pending";

  let rest = software?.upToDate ? "Up to date" : "";
  let tone: Tone = "neutral";
  let label: string | null = null;
  let onClick: () => void = () => {};
  const notes: string[] = [];

  if (available && online) {
    rest = `${available.version} available`;
    tone = "info";
    label = available.action === "retry" ? "Try again" : "Update";
    onClick = () => triggerUpdate(available.action);
    if (available.action === "retry" && result?.reason !== "suppressed")
      notes.push("This build is blocked on this runner until you retry.");
  } else if (result?.state === "updated") {
    rest = describeResult(result, runner.automaticUpdates).title;
    tone = "success";
  } else if (software?.updateAvailable) {
    rest = `${software.version} available`;
    tone = "info";
  }
  // A failure is what the line says; the button beside it still offers more.
  if (maintenanceFailed) {
    rest = `Runner update failed · ${formatRelativeTime(failure!.at)}`;
    tone = "danger";
  }
  if (outcome) {
    rest =
      available && available.version !== result?.version
        ? `${available.version} available · ${outcome.title}`
        : outcome.title;
    tone = "danger";
  }
  if (refusal) {
    rest = refusal;
    tone = "danger";
    if (feedback.state.phase === "failed") label = "Try again";
  }

  if (
    attempt?.held &&
    !["draining", "interrupting", "resuming"].includes(attempt.phase)
  )
    notes.push("New work waits until the update finishes.");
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

  if (busy) {
    label = "Update";
  } else if (attempt) {
    label = draining ? "Update now" : "Update";
    onClick = () => setConfirmNow(true);
  }
  const working = busy || (Boolean(attempt) && !draining);
  const shown: ActionFeedbackState = busy
    ? feedback.state
    : attempt
      ? serverFeedback
      : { phase: "idle" };

  const hasDetails = Boolean(
    notes.length ||
    manual ||
    needsCommand ||
    maintenanceFailed ||
    outcome?.detail
  );
  const manualOnly =
    manual && !notes.length && !needsCommand && !maintenanceFailed && !outcome;

  return (
    <Group title="Runner software" id="software" data-testid="runner-software">
      {software?.updateAvailable && software.blocked && (
        <RunnerDownloadsBlocked blocked={software.blocked} />
      )}
      <RowList data-testid="runner-update">
        <Row
          keepTrailingInline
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
            <ActionLine
              state={shown}
              rest={rest}
              restKey={rest}
              tone={tone}
              data-testid="runner-update-status"
              action={
                <>
                  {draining && !busy && (
                    <Button
                      variant="ghost"
                      size="inline"
                      className="text-body-sm text-info hover:underline"
                      disabled={start.isPending}
                      onClick={triggerCancel}
                    >
                      Cancel
                    </Button>
                  )}
                  {hasDetails && (
                    <ActionDetails
                      title="Runner software"
                      label={manualOnly ? "Update it yourself" : "Details"}
                    >
                      {maintenanceFailed && (
                        <>
                          <p className="text-body-md">
                            It failed while {maintenanceSteps[failure!.step]}{" "}
                            (exit {failure!.exitCode}). Read the updater’s log
                            on {runner.name}:
                          </p>
                          <RunnerCommand
                            value={LOG_COMMAND}
                            label="Update log"
                          />
                        </>
                      )}
                      {outcome?.detail && (
                        <p className="text-body-md">{outcome.detail}</p>
                      )}
                      {notes.map((note) => (
                        <p key={note} className="text-body-md">
                          {note}
                        </p>
                      ))}
                      {needsCommand && <UpdateCommand />}
                      {manual && (
                        <RunnerCommand value={manual} label="Update" />
                      )}
                    </ActionDetails>
                  )}
                </>
              }
            />
          }
          trailing={
            <ActionButton
              label={label}
              labels={["Update", "Update now", "Try again"]}
              variant={
                label === "Try again" && !attempt ? "primary" : "secondary"
              }
              pending={working}
              disabled={!online || (draining && start.isPending)}
              onClick={onClick}
              data-testid={`runner-update-${runner.id}`}
            />
          }
          bar={<ActionBar state={shown} label="Runner update" />}
        />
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
