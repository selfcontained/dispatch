import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { CommandBlock } from "@/components/ui/command-block";
import { formatShortDateTime } from "@/lib/format";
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
  { label: string; tone: BadgeTone }
> = {
  kept: { label: "Kept", tone: "success" },
  unverified: { label: "Not verified", tone: "warning" },
  missing: { label: "Missing", tone: "danger" },
  expired: { label: "Expired", tone: "neutral" },
};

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

function PreV2Point({ point }: { point: PreV2RecoveryPoint }): JSX.Element {
  const status = STATUS[point.status];
  const versions =
    point.previousVersion && point.targetVersion
      ? `Dispatch ${point.previousVersion} before the ${point.targetVersion} update`
      : "Dispatch before the 2.x update";
  const facts = [
    point.sizeBytes !== null ? formatBytes(point.sizeBytes) : null,
    point.createdAt ? `taken ${formatShortDateTime(point.createdAt)}` : null,
    point.status === "expired"
      ? `deleted ${formatShortDateTime(point.expiresAt)}`
      : point.path
        ? `kept until ${formatShortDateTime(point.expiresAt)}`
        : null,
  ].filter(Boolean);
  return (
    <section
      aria-label="Pre-v2 backup"
      data-testid="pre-v2-recovery-point"
      className="space-y-2 border-t border-border-subtle pt-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-body-sm font-medium text-foreground">
          Pre-v2 backup
        </h3>
        <Badge tone={status.tone} size="sm">
          {status.label}
        </Badge>
      </div>
      <p className="text-body-sm text-muted-foreground">
        {[versions, ...facts].join(" · ")}
      </p>
      {point.reason ? (
        <p className="text-body-sm text-foreground">{point.reason}</p>
      ) : null}
      {point.path ? (
        <CommandBlock text={point.path} label="Copy folder path" />
      ) : null}
      {point.restoreGuide && point.status !== "expired" ? (
        <p className="text-body-sm text-foreground">
          To go back to {point.previousVersion ?? "1.x"}, follow{" "}
          <code className="font-mono text-label-sm">RESTORE.md</code> in this
          folder, or hand the folder to an agent. Everything done since the
          update is lost.
        </p>
      ) : null}
      {point.path &&
      point.notIncluded.length > 0 &&
      point.status !== "expired" ? (
        <div className="text-body-sm text-muted-foreground">
          Not in the backup:
          <ul className="mt-1 list-disc space-y-0.5 pl-5 break-words">
            {point.notIncluded.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
