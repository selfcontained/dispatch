import { AlertCircle, Info } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export function LaunchTargetError({
  queries,
  compact = false,
}: {
  compact?: boolean;
  queries: {
    isError: boolean;
    error: Error | null;
    data?: unknown;
    info?: unknown;
    refetch: () => Promise<unknown>;
  }[];
}) {
  const failed = queries.filter((query) => query.isError);
  const cached = failed.every(
    (query) => query.data !== undefined || query.info !== undefined
  );
  const message = cached
    ? "Using saved launch options"
    : "Launch options unavailable";
  const retry = () => {
    void Promise.all(failed.map((query) => query.refetch()));
  };
  const Icon = cached ? Info : AlertCircle;
  return (
    <div
      className={cn(
        compact
          ? failed.length > 0
            ? "min-w-6 flex-1 text-label-xs"
            : "min-w-0 flex-1 text-label-xs"
          : "min-h-8 text-body-sm",
        cached ? "text-muted-foreground" : "text-warning-ink"
      )}
      role="status"
    >
      {failed.length > 0 && (
        <>
          {compact && (
            <div className="flex justify-end sm:hidden">
              <Button
                type="button"
                variant="link"
                size="inline"
                className="size-6 shrink-0 p-1 text-inherit"
                aria-label={`${message}. Retry`}
                title={`${message}. Retry`}
                onClick={retry}
              >
                <Icon aria-hidden="true" className="size-4" />
              </Button>
            </div>
          )}
          <div
            className={cn(
              "items-center gap-2",
              compact ? "hidden justify-end sm:flex" : "flex justify-between"
            )}
          >
            <span className={compact ? "truncate" : undefined}>{message}</span>
            <Button
              type="button"
              className="shrink-0 text-inherit"
              variant="link"
              size="inline"
              onClick={retry}
            >
              Retry
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
