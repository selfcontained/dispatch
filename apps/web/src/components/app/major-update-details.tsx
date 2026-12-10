import { ArrowDownToLine, ExternalLink } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { formatShortDateTime } from "@/lib/format";
import { majorVersion } from "./release-utils";
import { V2UpdateFacts } from "./v2-update-confirm-dialog";

type MajorUpdateDetailsProps = {
  /** The newer-major release on offer. */
  target: string;
  /** The running version, when known. */
  current: string | null;
  publishedAt?: string | null;
  url?: string | null;
  /** Off where the surrounding card already says it. */
  showChoiceNote?: boolean;
};

/**
 * What we know about a newer major before the person chooses it: labelled
 * facts from the release data and a link to the full release. Never installs.
 */
export function MajorUpdateDetails({
  target,
  current,
  publishedAt,
  url,
  showChoiceNote = true,
}: MajorUpdateDetailsProps): JSX.Element {
  return (
    <div className="flex flex-col gap-3" data-testid="major-update-details">
      <div className="flex flex-wrap items-center gap-2">
        <ArrowDownToLine aria-hidden className="h-4 w-4 text-info" />
        <span className="font-mono text-body-md font-semibold text-foreground">
          {target}
        </span>
        <Badge tone="info">New major</Badge>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-body-md">
        {current && (
          <>
            <dt className="text-muted-foreground">You have</dt>
            <dd className="font-mono">{current}</dd>
          </>
        )}
        {publishedAt && (
          <>
            <dt className="text-muted-foreground">Released</dt>
            <dd>{formatShortDateTime(publishedAt)}</dd>
          </>
        )}
      </dl>
      {majorVersion(target) === 2 && <V2UpdateFacts />}
      {showChoiceNote && (
        <p className="text-body-sm text-muted-foreground">
          Installs only when you choose.
        </p>
      )}
      {url && (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 self-start text-body-sm text-info hover:underline"
        >
          <ExternalLink aria-hidden className="h-3 w-3" />
          Release notes
        </a>
      )}
    </div>
  );
}
