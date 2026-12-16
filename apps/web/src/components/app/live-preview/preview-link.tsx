import { Check, Copy, ExternalLink, Monitor, X } from "lucide-react";
import { isPreviewId, previewOpenUrl } from "@dispatch/shared";
import { Badge } from "@/components/ui/badge";
import { IconButton } from "@/components/ui/icon-button";
import { RowButton } from "@/components/ui/row-button";
import { Hint } from "@/components/ui/tooltip";
import { useCopyText } from "@/hooks/use-copy";
import { usePreview, usePreviewProxyUnavailable } from "@/hooks/use-previews";
import { cn } from "@/lib/utils";
import { useOpenPreview } from "./target";

/** A managed preview's card: live status from the batch read and SSE. */
export function PreviewLink({
  agentId,
  previewId,
  title,
  openUrl,
  status,
  onOpen,
  onDismiss,
  testId,
  placement,
}: {
  agentId?: string;
  previewId: string;
  /** Snapshot values from the post, until live metadata arrives. */
  title?: string;
  openUrl?: string;
  status?: "open" | "closed";
  onOpen?: () => void;
  onDismiss?: () => void;
  testId?: string;
  placement: "sidebar" | "chat" | "resources";
}) {
  const { data: live } = usePreview(previewId);
  const proxyUnavailable = usePreviewProxyUnavailable();
  const [copied, copy] = useCopyText();
  // An id the batch read omits is gone (pruned or never visible).
  const closed = live === null || (live?.status ?? status) === "closed";
  const name = live?.title || title || "Preview";
  const href = live?.openUrl ?? openUrl ?? previewOpenUrl(previewId);
  const open = useOpenPreview(closed ? undefined : agentId, previewId, name);
  const canOpenTab = !closed && !proxyUnavailable;
  if (!isPreviewId(previewId)) return null;
  const sidebar = placement === "sidebar";
  const label = (
    <>
      <Monitor
        aria-hidden="true"
        className={cn(
          "size-icon-md shrink-0",
          closed ? "text-muted-foreground" : "text-primary"
        )}
      />
      <span className="truncate">{name}</span>
    </>
  );
  const titleClass = cn(
    "flex min-w-0 flex-1 items-center text-body-sm",
    closed ? "text-muted-foreground" : "text-foreground",
    sidebar
      ? "min-h-7 gap-3 font-mono text-label-sm"
      : "min-h-9 gap-2 font-medium",
    placement === "chat" && "pl-2.5 pr-3"
  );

  return (
    <div
      data-testid={testId}
      data-agent-control="true"
      data-preview-status={closed ? "closed" : "open"}
      role="group"
      aria-label={name}
      onClick={(event) => event.stopPropagation()}
      className={cn(
        "flex min-w-0 max-w-full items-center",
        // Match the metadata rows. Their 8px gaps accommodate the taller
        // touch targets without adding a card or a second line.
        sidebar && "h-7",
        placement === "chat" &&
          "w-fit rounded-lg border border-border-subtle bg-surface-subtle pr-1",
        placement === "resources" && "w-full"
      )}
    >
      {open ? (
        <Hint label={`Preview here · ${name}`}>
          <RowButton
            aria-label={`Preview here · ${name}`}
            className={titleClass}
            onClick={() => {
              onOpen?.();
              open();
            }}
          >
            {label}
          </RowButton>
        </Hint>
      ) : canOpenTab ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open site in a new tab · ${name}`}
          className={cn(
            titleClass,
            "rounded-md hover:underline focus-ring-inset pointer-coarse:min-h-11"
          )}
        >
          {label}
          <ExternalLink className="size-icon-sm shrink-0 text-muted-foreground" />
        </a>
      ) : (
        <span className={titleClass}>
          {label}
          {closed && (
            <Badge size="sm" className="ml-1">
              Closed
            </Badge>
          )}
        </span>
      )}
      {!closed && (
        <>
          {placement === "chat" && (
            <span
              aria-hidden="true"
              className="mr-1 h-4 border-l border-border"
            />
          )}
          {open && canOpenTab && (
            <IconButton
              asChild
              size="icon-sm"
              label="Open site in a new tab"
              tooltip="Open site in a new tab"
            >
              <a href={href} target="_blank" rel="noopener noreferrer">
                <ExternalLink />
              </a>
            </IconButton>
          )}
          <IconButton
            size="icon-sm"
            tone={copied ? "success" : "neutral"}
            label={copied ? "Copied" : "Copy link"}
            onClick={() => copy(new URL(href, window.location.origin).href)}
          >
            {copied ? <Check /> : <Copy />}
          </IconButton>
        </>
      )}
      {onDismiss && (
        <IconButton
          size="icon-sm"
          className="text-faint hover:text-foreground"
          label={`Hide preview ${name} from sidebar`}
          tooltip="Hide preview from sidebar"
          onClick={onDismiss}
        >
          <X />
        </IconButton>
      )}
    </div>
  );
}
