import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";

import {
  RunnerCommand,
  RunnerDownloadsBlocked,
  useRunnerInstaller,
} from "@/components/app/runner-onboarding";
import {
  describeResult,
  maintenanceSteps,
  PHASES,
  sameRevision,
  SKIPPED,
  UpdateCommand,
  updatesItself,
} from "./update-text";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Switch } from "@/components/ui/switch";
import {
  useRunnerUpdatePolicy,
  useStartRunnerUpdate,
  type Runner,
} from "@/hooks/use-runners";
import { ApiError } from "@/lib/api";
import { formatRelativeTime } from "@/lib/format";
import {
  compareReleaseTags,
  plainReleaseTag,
  betaReleaseTag,
} from "@dispatch/shared";
import { Group, Row, RowList, StepBar, type Tone } from "./parts";
import { RUNNER_UPDATE_STEPS, runnerUpdateStep } from "./summary";

const LOG_COMMAND = "sudo cat /opt/dispatch-runner/last-maintenance.log";

/** The wanted build, compared with what the runner reports. */
function useBuildStatus(runner: Runner) {
  const installer = useRunnerInstaller(true);
  const health = runner.health;
  const target = installer.data;
  const refetch = installer.refetch;
  if (!health || !target) return { target, updateAvailable: false, refetch };
  const reported = health.version.replace(/^v/, "");
  const sameBuild =
    target.version === reported &&
    Boolean(target.revision && health.revision) &&
    sameRevision(health.revision!, target.revision!);
  const comparable = [target.version, reported].every(
    (version) =>
      plainReleaseTag.test(`v${version}`) || betaReleaseTag.test(`v${version}`)
  );
  const updateAvailable =
    comparable &&
    (compareReleaseTags(`v${target.version}`, `v${reported}`) > 0 ||
      (target.version === reported &&
        Boolean(target.revision && health.revision) &&
        !sameBuild));
  return { target, sameBuild, updateAvailable, refetch };
}

export function RunnerSoftware({ runner }: { runner: Runner }): JSX.Element {
  const start = useStartRunnerUpdate(runner.id);
  const policy = useRunnerUpdatePolicy(runner.id);
  const [confirmNow, setConfirmNow] = useState(false);
  const draining = runner.update?.attempt?.phase === "draining";
  // The question is moot once the wait ends by itself.
  useEffect(() => {
    if (!draining) setConfirmNow(false);
  }, [draining]);
  const build = useBuildStatus(runner);
  const { attempt, available, result, previousBuildAgents } =
    runner.update ?? {};
  const health = runner.health;
  const failure = health?.maintenanceFailure;
  const online = runner.status === "online";
  const pending =
    start.isPending && typeof start.variables === "object"
      ? start.variables.action
      : undefined;
  // A refusal is stale once an update is running or has landed.
  const error =
    (attempt && attempt.phase !== "draining") ||
    (!available && result?.state === "updated")
      ? null
      : start.error;
  const failed = result !== undefined && result.state !== "updated";

  let meta: React.ReactNode = build.sameBuild ? "Up to date" : null;
  let metaTone: Tone = "neutral";
  let trailing: React.ReactNode = null;
  const notes: string[] = [];

  if (attempt) {
    const count = attempt.agents ?? 0;
    const agents = `${count} ${count === 1 ? "agent" : "agents"}`;
    const phase = !online
      ? "Waiting for the runner to reconnect…"
      : attempt.phase === "draining"
        ? `Waiting on ${agents}`
        : attempt.phase === "interrupting"
          ? attempt.agents
            ? `Interrupting ${agents}`
            : "Interrupting agents…"
          : attempt.phase === "resuming"
            ? `Resuming ${agents}`
            : PHASES[attempt.phase];
    meta = `${attempt.version ? `Updating to ${attempt.version}` : "Updating"} · ${phase}`;
    metaTone = "info";
    trailing =
      attempt.phase === "draining" ? (
        <>
          <Button
            size="sm"
            variant="ghost"
            pending={pending === "cancel"}
            disabled={start.isPending}
            onClick={() =>
              start.mutate({ action: "cancel", attemptId: attempt.id })
            }
          >
            Cancel
          </Button>
          <Button
            size="sm"
            variant="secondary"
            pending={pending === "force"}
            disabled={start.isPending}
            onClick={() => setConfirmNow(true)}
          >
            Update now
          </Button>
        </>
      ) : (
        <div className="w-24">
          <StepBar
            steps={RUNNER_UPDATE_STEPS}
            current={runnerUpdateStep(attempt.phase)}
            label="Runner update"
          />
        </div>
      );
    if (
      attempt.held &&
      !["draining", "interrupting", "resuming"].includes(attempt.phase)
    )
      notes.push("New work waits until the update finishes.");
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
        variant="secondary"
        pending={start.isPending}
        onClick={() => start.mutate(available.action)}
        data-testid={`runner-update-${runner.id}`}
      >
        {available.action === "retry" ? "Retry" : "Update"}
      </Button>
    );
    if (available.action === "retry" && result?.reason !== "suppressed")
      notes.push("This build is blocked on this runner until you retry.");
  } else if (result?.state === "updated") {
    meta = describeResult(result, runner.automaticUpdates).title;
    metaTone = "success";
  } else if (build.updateAvailable && build.target) {
    meta = `${build.target.version} available`;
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
    build.updateAvailable && build.target?.command && !updatesItself(runner)
      ? build.target.command
      : null;

  return (
    <Group title="Runner software" id="software" data-testid="runner-software">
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
      {!attempt && build.updateAvailable && build.target?.blocked && (
        <RunnerDownloadsBlocked
          blocked={build.target.blocked}
          onRetry={() => void build.refetch()}
        />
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
          meta={error ? <span role="alert">{error.message}</span> : meta}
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
                    ? policy.error.message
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
        onConfirm={async () => {
          if (attempt)
            await start.mutateAsync({ action: "force", attemptId: attempt.id });
        }}
      />
    </Group>
  );
}
