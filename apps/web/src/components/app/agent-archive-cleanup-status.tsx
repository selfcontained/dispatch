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
}: {
  agentId: string;
  cleanup: HistoryArchiveCleanup;
  className?: string;
}) {
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const retryMutation = useRetryArchiveCleanup();
  const discardMutation = useDiscardArchiveCleanup();

  const isFailed = cleanup.status === "failed";
  const shortError = summarizeCleanupError(cleanup.lastError);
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
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-label-xs",
        className
      )}
      onClick={(e) => e.stopPropagation()}
      data-testid={`archive-cleanup-${agentId}`}
    >
      <Hint label={detailTooltip}>
        <span
          className={cn(
            "inline-flex min-w-0 max-w-full items-center gap-1 truncate",
            isFailed ? "text-destructive" : "text-warning"
          )}
        >
          {isFailed ? (
            <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
          ) : (
            <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
          )}
          <span className="truncate">{label}</span>
        </span>
      </Hint>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-5 px-1.5 text-label-xs"
          pending={retryMutation.isPending}
          disabled={retryMutation.isPending || discardMutation.isPending}
          onClick={handleRetry}
        >
          Retry
        </Button>
        {isFailed && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-5 px-1.5 text-label-xs text-muted-foreground hover:text-destructive"
            disabled={retryMutation.isPending || discardMutation.isPending}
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
