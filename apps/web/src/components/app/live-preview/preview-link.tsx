import { Check, Copy, ExternalLink, Monitor, X } from "lucide-react";
import { IconButton } from "@/components/ui/icon-button";
import { RowButton } from "@/components/ui/row-button";
import { Hint } from "@/components/ui/tooltip";
import { useCopyText } from "@/hooks/use-copy";
import { cn } from "@/lib/utils";
import { previewUrl, useOpenPreview } from "./target";

export function PreviewLink({
  agentId,
  href,
  title,
  onOpen,
  onDismiss,
  testId,
  placement,
}: {
  agentId?: string;
  href: string;
  title?: string;
  onOpen?: () => void;
  onDismiss?: () => void;
  testId?: string;
  placement: "sidebar" | "chat" | "resources";
}) {
  const open = useOpenPreview(agentId, href, title);
  const [copied, copy] = useCopyText();
  const url = previewUrl(href);
  if (!url) return null;
  const name = title || url.host;
  const sidebar = placement === "sidebar";
  const label = (
    <>
      <Monitor
        aria-hidden="true"
        className="size-icon-md shrink-0 text-primary"
      />
      <span className="truncate">{name}</span>
    </>
  );
  const titleClass = cn(
    "flex min-w-0 flex-1 items-center text-body-sm text-foreground",
    sidebar
      ? "min-h-7 gap-3 font-mono text-label-sm"
      : "min-h-9 gap-2 font-medium",
    placement === "chat" && "pl-2.5 pr-3"
  );

  return (
    <div
      data-testid={testId}
      data-agent-control="true"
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
      ) : (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open site in a new tab · ${name}`}
          className={cn(
            titleClass,
            "rounded-md hover:underline focus-ring-inset pointer-coarse:min-h-11"
          )}
        >
          {label}
          <ExternalLink className="size-icon-sm shrink-0 text-muted-foreground" />
        </a>
      )}
      {placement === "chat" && (
        <span aria-hidden="true" className="mr-1 h-4 border-l border-border" />
      )}
      {open && (
        <IconButton
          asChild
          size="icon-sm"
          label="Open site in a new tab"
          tooltip={`Open site · ${url.host}`}
        >
          <a href={href} target="_blank" rel="noreferrer">
            <ExternalLink />
          </a>
        </IconButton>
      )}
      <IconButton
        size="icon-sm"
        tone={copied ? "success" : "neutral"}
        label={copied ? "Copied" : "Copy link"}
        onClick={() => copy(href.startsWith("/") ? url.href : href)}
      >
        {copied ? <Check /> : <Copy />}
      </IconButton>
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
