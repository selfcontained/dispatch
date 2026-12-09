import { useEffect, useRef } from "react";
import { CheckCircle2, ExternalLink } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  ActionFeedbackBar,
  ActionFeedbackStatus,
} from "@/components/ui/action-feedback";
import { Button } from "@/components/ui/button";
import { OperationLog, PhaseProgress } from "@/components/app/release-shared";
import type { ReleaseJob } from "@/hooks/use-release-stream";
import { cleanError, formatProgressLabel } from "./release-utils";
import { Card, Panel } from "@/components/ui/card";
import { Alert } from "@/components/ui/alert";

type OperationTakeoverProps = {
  job: ReleaseJob;
  phasesOrder: string[];
  isDone: boolean;
  isFailed: boolean;
  isRestarting: boolean;
  postRestartPolling: boolean;
  status: { tag: string | null; deployedAt: string | null } | null;
  onDismiss: () => void;
  onRetry?: () => void;
};

export function OperationTakeover({
  job,
  phasesOrder,
  isDone,
  isFailed,
  isRestarting,
  postRestartPolling,
  status,
  onDismiss,
  onRetry,
}: OperationTakeoverProps): JSX.Element {
  const waiting = !isDone && !isFailed && (isRestarting || postRestartPolling);
  const progress =
    isDone && job.jobType === "update"
      ? {
          step: "update-complete",
          label: "Update complete",
          detail: "Dispatch is ready. Reloading the app…",
        }
      : waiting && !job.progress?.step.startsWith("restart-")
        ? {
            step: "restarting-service",
            label: "Restarting Dispatch…",
            detail: "This page reloads when Dispatch is back.",
          }
        : job.progress;
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [job.log]);

  return (
    <div
      data-testid="release-operation-panel"
      className={cn(
        "flex min-h-0 flex-col md:flex-row",
        job.jobType === "update" ? "h-[720px] shrink-0 md:h-[560px]" : "h-full"
      )}
    >
      {/* Left column — controls */}
      <div
        className={cn(
          "flex md:w-[360px] shrink-0 flex-col overflow-y-auto border-b md:border-b-0 md:border-r border-edge p-4 md:p-6",
          job.jobType === "update"
            ? "h-[496px] gap-4 md:h-full md:gap-6"
            : "gap-6"
        )}
      >
        <div
          data-testid="release-current-step"
          className={cn(
            job.jobType === "update"
              ? "h-[216px] shrink-0 overflow-y-auto"
              : "contents"
          )}
        >
          {progress && (
            <Panel className={cn(job.jobType === "update" && "h-full")}>
              <div className="section-label">Current step</div>
              <div className="mt-2 text-body-md font-medium text-foreground">
                {progress.label}
              </div>
              {progress.detail && (
                <div className="mt-1 text-body-sm text-muted-foreground">
                  {progress.detail}
                </div>
              )}
              {formatProgressLabel({ ...job, progress }) && (
                <div className="mt-2 text-body-sm font-medium text-info">
                  {formatProgressLabel({ ...job, progress })}
                </div>
              )}
              {progress.totalBytes &&
                progress.bytesReceived !== null &&
                progress.bytesReceived !== undefined &&
                progress.totalBytes > 0 && (
                  <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-fill-hover">
                    <div
                      className="h-full rounded-full bg-info transition-[width] duration-200"
                      style={{
                        width: `${Math.min(
                          100,
                          (progress.bytesReceived / progress.totalBytes) * 100
                        )}%`,
                      }}
                    />
                  </div>
                )}
            </Panel>
          )}
        </div>

        <PhaseProgress
          job={job}
          phasesOrder={phasesOrder}
          isFailed={isFailed}
          isRestarting={isRestarting}
        />

        {job.runUrl && (
          <a
            href={job.runUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 self-start text-body-sm text-info hover:underline"
          >
            <ExternalLink className="h-3 w-3" />
            View GitHub Actions run
          </a>
        )}

        <div
          data-testid="release-operation-status"
          className={cn(
            job.jobType === "update" ? "min-h-28 shrink-0" : "contents"
          )}
        >
          {waiting && (
            <div className="space-y-2">
              <ActionFeedbackStatus
                state={{ phase: "progress", label: "Restarting Dispatch…" }}
              />
              <ActionFeedbackBar
                state={{ phase: "progress", label: "Restarting Dispatch…" }}
                label="Restarting Dispatch"
              />
            </div>
          )}

          {isDone && (
            <div className="flex flex-col gap-3">
              <Card
                variant="panel"
                tone="success"
                className="flex items-center gap-2 p-3 text-body-md text-success"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  {job.jobType === "update" ? "Updated to" : "Released"}{" "}
                  <span className="font-mono font-semibold">
                    {job.tag ?? status?.tag}
                  </span>
                </span>
              </Card>
              {job.jobType === "update" && (
                <div className="text-body-sm text-muted-foreground">
                  Reloading the app…
                </div>
              )}
              <Button
                onClick={onDismiss}
                className="self-start text-muted-foreground hover:text-foreground"
              >
                Done
              </Button>
            </div>
          )}

          {isFailed && (
            <div className="flex flex-col gap-3">
              <Alert
                title={job.error ? cleanError(job.error) : "Operation failed."}
                action={
                  onRetry
                    ? { label: "Try again", onClick: onRetry }
                    : undefined
                }
              />
              {!onRetry && (
                <Button
                  onClick={onDismiss}
                  className="self-start text-muted-foreground hover:text-foreground"
                >
                  Dismiss
                </Button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right column — log */}
      <OperationLog
        logRef={logRef}
        job={job}
        isRestarting={isRestarting}
        postRestartPolling={postRestartPolling}
      />
    </div>
  );
}
