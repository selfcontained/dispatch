import { useEffect, useRef } from "react";
import { CheckCircle2, ExternalLink } from "lucide-react";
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
  status: { tag: string | null; deployedAt: string | null } | null;
  onDismiss: () => void;
};

/** A release being cut, from the admin Releases page. */
export function OperationTakeover({
  job,
  phasesOrder,
  isDone,
  isFailed,
  status,
  onDismiss,
}: OperationTakeoverProps): JSX.Element {
  const progress = job.progress;
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [job.log]);

  return (
    <div
      data-testid="release-operation-panel"
      className="flex h-full min-h-0 flex-col md:flex-row"
    >
      {/* Left column — controls */}
      <div className="flex shrink-0 flex-col gap-6 overflow-y-auto border-b border-edge p-4 md:w-[360px] md:border-b-0 md:border-r md:p-6">
        {progress && (
          <Panel data-testid="release-current-step">
            <div className="section-label">Current step</div>
            <div className="mt-2 text-body-md font-medium text-foreground">
              {progress.label}
            </div>
            {progress.detail && (
              <div className="mt-1 text-body-sm text-muted-foreground">
                {progress.detail}
              </div>
            )}
            {formatProgressLabel(job) && (
              <div className="mt-2 text-body-sm font-medium text-info">
                {formatProgressLabel(job)}
              </div>
            )}
          </Panel>
        )}

        <PhaseProgress
          job={job}
          phasesOrder={phasesOrder}
          isFailed={isFailed}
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

        {isDone && (
          <div className="flex flex-col gap-3">
            <Card
              variant="panel"
              tone="success"
              className="flex items-center gap-2 p-3 text-body-md text-success"
            >
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>
                Released{" "}
                <span className="font-mono font-semibold">
                  {job.tag ?? status?.tag}
                </span>
              </span>
            </Card>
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
            />
            <Button
              onClick={onDismiss}
              className="self-start text-muted-foreground hover:text-foreground"
            >
              Dismiss
            </Button>
          </div>
        )}
      </div>

      {/* Right column — log */}
      <OperationLog logRef={logRef} job={job} />
    </div>
  );
}
