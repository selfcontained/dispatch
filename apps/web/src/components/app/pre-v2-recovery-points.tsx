import { useQuery } from "@tanstack/react-query";
import { ChevronRight, CircleAlert, TriangleAlert, Undo2 } from "lucide-react";
import { api } from "@/lib/api";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { CommandBlock } from "@/components/ui/command-block";
import { formatShortDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { formatBytes } from "./service-resources-format";

/** Same shape on every install kind (Linux service, Mac app). */
export type PreV2RecoveryPoint = {
  transactionId: string;
  platform: "linux" | "macos";
  status: "kept" | "unverified" | "missing" | "expired";
  previousVersion: string | null;
  targetVersion: string | null;
  path: string | null;
  restoreGuide: string | null;
  sizeBytes: number | null;
  createdAt: string | null;
  expiresAt: string;
  reason: string | null;
  notIncluded: string[];
};

const STATUS: Record<
  PreV2RecoveryPoint["status"],
  { label: string; tone: BadgeTone; reason: string }
> = {
  kept: { label: "Kept", tone: "success", reason: "text-foreground" },
  unverified: {
    label: "Not verified",
    tone: "warning",
    reason: "text-warning-ink",
  },
  missing: { label: "Missing", tone: "danger", reason: "text-danger" },
  expired: {
    label: "Expired",
    tone: "neutral",
    reason: "text-muted-foreground",
  },
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days until the backup is deleted; null once it is due. */
export function daysLeft(expiresAt: string, now = Date.now()): number | null {
  const remaining = Date.parse(expiresAt) - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  return Math.ceil(remaining / DAY_MS);
}

/** The backup taken before the one-way 1.x → 2.x update, and where it is. */
export function PreV2RecoveryPoints(): JSX.Element | null {
  const recovery = useQuery({
    queryKey: ["pre-v2-recovery"],
    queryFn: () => api<PreV2RecoveryPoint[]>("/api/v1/app/pre-v2-recovery"),
  });
  // Keep cached rows through a failed refetch: the path matters most while
  // the server is down for a restore.
  if (recovery.isError && !recovery.data)
    return (
      <p className="text-body-sm text-muted-foreground">
        Couldn’t read the pre-v2 backup record.
      </p>
    );
  if (!recovery.data?.length) return null;
  return (
    <>
      {recovery.data.map((point) => (
        <PreV2Point key={point.transactionId} point={point} />
      ))}
    </>
  );
}

type Fact = { label: string; value: string; mono?: boolean };

function PreV2Point({ point }: { point: PreV2RecoveryPoint }): JSX.Element {
  const status = STATUS[point.status];
  const expired = point.status === "expired";
  const left = point.path && !expired ? daysLeft(point.expiresAt) : null;
  const facts: Fact[] = [
    {
      label: "From",
      value:
        point.previousVersion && point.targetVersion
          ? `${point.previousVersion} → ${point.targetVersion}`
          : "1.x → 2.x",
      mono: true,
    },
  ];
  if (point.sizeBytes !== null)
    facts.push({ label: "Size", value: formatBytes(point.sizeBytes) });
  if (point.createdAt)
    facts.push({ label: "Taken", value: formatShortDateTime(point.createdAt) });
  if (expired)
    facts.push({
      label: "Deleted",
      value: formatShortDateTime(point.expiresAt),
    });
  else if (point.path)
    facts.push({
      label: "Kept until",
      value: formatShortDateTime(point.expiresAt),
    });

  return (
    <section
      aria-label="Pre-v2 backup"
      data-testid="pre-v2-recovery-point"
      className="space-y-3 border-t border-border-subtle pt-3"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="text-body-sm font-medium text-foreground">
          Pre-v2 backup
        </h3>
        <Badge tone={status.tone} size="sm">
          {status.label}
        </Badge>
        {left !== null ? (
          <span
            data-testid="pre-v2-days-left"
            className={cn(
              "ml-auto text-body-sm font-medium tabular-nums",
              left <= 7 ? "text-warning-ink" : "text-foreground"
            )}
          >
            {left === 1 ? "1 day left" : `${left} days left`}
          </span>
        ) : null}
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
        {facts.map((fact) => (
          <div key={fact.label} className="min-w-0">
            <dt className="text-label-xs uppercase tracking-wider text-muted-foreground">
              {fact.label}
            </dt>
            <dd
              className={cn(
                "mt-0.5 break-words text-body-sm tabular-nums text-foreground",
                fact.mono && "font-mono"
              )}
            >
              {fact.value}
            </dd>
          </div>
        ))}
      </dl>

      {point.reason ? (
        <p className={cn("flex items-start gap-2 text-body-sm", status.reason)}>
          <CircleAlert
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0"
          />
          {point.reason}
        </p>
      ) : null}

      {point.path ? (
        <CommandBlock text={point.path} label="Copy folder path" />
      ) : null}

      {point.restoreGuide && !expired ? (
        <div
          data-testid="pre-v2-restore"
          className="flex items-start gap-2 text-body-sm"
        >
          <Undo2
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          />
          <div className="min-w-0 space-y-0.5">
            <p className="text-foreground">
              <span className="font-medium">
                Go back to {point.previousVersion ?? "1.x"}:
              </span>{" "}
              follow <code className="font-mono text-label-sm">RESTORE.md</code>{" "}
              in this folder, or hand the folder to an agent.
            </p>
            <p className="flex items-start gap-1.5 text-warning-ink">
              <TriangleAlert
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
              />
              Everything done since the update is lost.
            </p>
          </div>
        </div>
      ) : null}

      {point.path && point.notIncluded.length > 0 && !expired ? (
        <Collapsible>
          <CollapsibleTrigger className="group flex items-center gap-1 rounded-sm text-label-xs uppercase tracking-wider text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronRight
              aria-hidden="true"
              className="size-3.5 transition-transform group-data-[state=open]:rotate-90"
            />
            Not in the backup ({point.notIncluded.length})
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ul className="mt-1.5 list-disc space-y-1 break-words pl-9 text-body-sm text-muted-foreground">
              {point.notIncluded.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </section>
  );
}
