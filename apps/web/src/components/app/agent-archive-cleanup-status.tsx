import { useState } from "react";
import { AlertCircle, Clock } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Hint } from "@/components/ui/tooltip";
import { toast } from "@/components/ui/toast";
import {
  useDiscardArchiveCleanup,
  useRetryArchiveCleanup,
  type HistoryArchiveCleanup,
} from "@/hooks/use-agent-history";
import { cn } from "@/lib/utils";

function summarizeCleanupError(raw: string | null): string {
  if (!raw) return "Archive hook failed";
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (singleLine.length <= 72) return singleLine;
  return `${singleLine.slice(0, 71)}…`;
}

export function AgentArchiveCleanupStatus({
  agentId,
  cleanup,
  className,
  detailed = false,
}: {
  agentId: string;
  cleanup: HistoryArchiveCleanup;
  className?: string;
  detailed?: boolean;
}) {
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const retryMutation = useRetryArchiveCleanup();
  const discardMutation = useDiscardArchiveCleanup();

  const isFailed = cleanup.status === "failed";
  const shortError = detailed
    ? cleanup.lastError?.trim() || "Archive hook failed"
    : summarizeCleanupError(cleanup.lastError);
  const label = isFailed ? `Cleanup failed · ${shortError}` : "Cleanup pending";
  const detailTooltip = cleanup.lastError
    ? `${cleanup.lastError} (${cleanup.attempts}/${cleanup.maxAttempts})`
    : `Attempt ${cleanup.attempts}/${cleanup.maxAttempts}`;

  const handleRetry = (e: React.MouseEvent) => {
    e.stopPropagation();
    retryMutation.mutate(agentId, {
      onError: (error) => {
        toast.error("Couldn’t retry cleanup.", { error });
      },
    });
  };

  const handleDiscardOpen = (e: React.MouseEvent) => {
    e.stopPropagation();
    setConfirmDiscardOpen(true);
  };

  return (
    <div
      className={cn("flex min-w-0 items-center gap-2 text-label-xs", className)}
      onClick={(e) => e.stopPropagation()}
      data-testid={`archive-cleanup-${agentId}`}
    >
      <Hint label={detailTooltip}>
        <span
          tabIndex={0}
          className={cn(
            "inline-flex min-w-0 flex-1 gap-1",
            detailed
              ? "max-h-32 items-start overflow-y-auto break-words"
              : "items-center truncate",
            isFailed ? "text-destructive" : "text-warning"
          )}
        >
          {isFailed ? (
            <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
          ) : (
            <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
          )}
          <span
            className={
              detailed ? "whitespace-pre-wrap break-words" : "truncate"
            }
          >
            {label}
          </span>
        </span>
      </Hint>
      <div className="flex shrink-0 items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="inline"
          className="text-label-xs"
          pending={retryMutation.isPending || cleanup.running}
          disabled={
            retryMutation.isPending ||
            discardMutation.isPending ||
            cleanup.running
          }
          onClick={handleRetry}
        >
          Retry
        </Button>
        {isFailed && (
          <Button
            type="button"
            variant="ghost"
            size="inline"
            className="text-label-xs text-muted-foreground hover:text-destructive"
            disabled={
              retryMutation.isPending ||
              discardMutation.isPending ||
              cleanup.running
            }
            onClick={handleDiscardOpen}
          >
            Discard
          </Button>
        )}
      </div>
      {isFailed && (
        <ConfirmDialog
          open={confirmDiscardOpen}
          onOpenChange={setConfirmDiscardOpen}
          title="Discard failed cleanup?"
          description="Drops the cleanup record and releases the agent’s worktree."
          confirmLabel="Discard"
          errorTitle="Couldn’t discard cleanup."
          tone="danger"
          onConfirm={() => discardMutation.mutateAsync(agentId)}
        />
      )}
    </div>
  );
}
