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
  return (
    <div
      className={cn(
        compact ? "min-w-0 flex-1 text-label-xs" : "min-h-8 text-body-sm",
        cached ? "text-muted-foreground" : "text-warning-ink"
      )}
      role="status"
    >
      {failed.length > 0 && (
        <div
          className={cn(
            "flex items-center gap-2",
            compact ? "justify-end" : "justify-between"
          )}
        >
          <span className={compact ? "truncate" : undefined}>
            {cached
              ? "Using saved launch options"
              : "Launch options unavailable"}
          </span>
          <Button
            type="button"
            className="shrink-0 text-inherit"
            variant="link"
            size="inline"
            onClick={() => {
              void Promise.all(failed.map((query) => query.refetch()));
            }}
          >
            Retry
          </Button>
        </div>
      )}
    </div>
  );
}
