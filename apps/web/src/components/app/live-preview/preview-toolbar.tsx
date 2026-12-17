import type { ReactNode } from "react";
import {
  AppWindow,
  ChevronDown,
  ChevronUp,
  Copy,
  Ellipsis,
  ExternalLink,
  RotateCw,
  X,
} from "lucide-react";
import {
  ActionMenu,
  ActionMenuContent,
  ActionMenuItem,
  ActionMenuSeparator,
  ActionMenuTrigger,
} from "@/components/ui/action-menu";
import { CopyButton } from "@/components/ui/copy-button";
import { IconButton } from "@/components/ui/icon-button";
import { RowButton } from "@/components/ui/row-button";
import { StatusDot, type StatusDotTone } from "@/components/ui/status-dot";
import { useCopyText } from "@/hooks/use-copy";
import { cn } from "@/lib/utils";

export type PreviewHealth = "live" | "loading" | "failed" | "closed";

const HEALTH: Record<PreviewHealth, { tone: StatusDotTone; label: string }> = {
  live: { tone: "success", label: "Live" },
  loading: { tone: "warning", label: "Loading" },
  failed: { tone: "danger", label: "Not reachable" },
  closed: { tone: "neutral", label: "Closed" },
};

// Browser-style: where the page is, then one connected group holding the
// pane's labelled action (Markup) and its window controls, then Close.
export function PreviewToolbar({
  title,
  host,
  health,
  dimensions,
  openUrl,
  canReload,
  viewControl,
  markupControl,
  fullScreen,
  collapsed,
  compactActions,
  onCollapse,
  onPopOut,
  onClose,
  onReload,
  busy,
  editing,
  noteCount,
}: {
  title: string;
  /** Where it runs: runner and target port, never the proxy's port. */
  host: string;
  health: PreviewHealth;
  /** The frame's size, `563 × 563`; empty until it is measured. */
  dimensions: string;
  /** `/api/v1/previews/<id>/open`; null when it would only fail. */
  openUrl: string | null;
  canReload: boolean;
  viewControl?: ReactNode;
  markupControl: ReactNode;
  fullScreen: boolean;
  collapsed: boolean;
  compactActions: boolean;
  onCollapse?: () => void;
  onPopOut?: () => void;
  onClose: () => void;
  onReload: () => void;
  busy: boolean;
  editing: boolean;
  noteCount: number;
}) {
  const [, copy] = useCopyText();
  // The stable, waking route: the same link the chat card copies.
  const link = openUrl && new URL(openUrl, window.location.origin).href;
  const name = title === "Preview" ? host : title;
  const status = HEALTH[health];
  const where = (
    <>
      <StatusDot tone={status.tone} title={status.label} aria-hidden="true" />
      <span className="sr-only">{status.label}: </span>
      <span className="min-w-0 shrink truncate text-body-sm font-medium text-foreground">
        {name}
      </span>
      {host && name !== host && (
        <span className="min-w-0 truncate font-mono text-label-sm text-muted-foreground [@container(max-width:420px)]:hidden">
          {host}
        </span>
      )}
    </>
  );
  const close = (
    <IconButton
      size="icon-sm"
      label="Close preview"
      disabled={busy}
      onClick={onClose}
    >
      <X />
    </IconButton>
  );
  const menu = (onPopOut || openUrl || canReload) && (
    <ActionMenu label="Preview options" title={host}>
      <ActionMenuTrigger asChild>
        <IconButton label="Preview options" size="icon-sm">
          <Ellipsis />
        </IconButton>
      </ActionMenuTrigger>
      <ActionMenuContent align="end">
        {onPopOut && (
          <ActionMenuItem
            className="flex items-center gap-2 text-foreground disabled-state"
            onSelect={onPopOut}
            disabled={busy || editing}
          >
            <AppWindow /> Pop out with Markup
          </ActionMenuItem>
        )}
        {openUrl && (
          <ActionMenuItem
            className="flex items-center gap-2 text-foreground"
            onSelect={() =>
              window.open(openUrl, "_blank", "noopener,noreferrer")
            }
          >
            <ExternalLink /> Open site in new tab
          </ActionMenuItem>
        )}
        {link && (
          <ActionMenuItem
            className="flex items-center gap-2 text-foreground"
            onSelect={() => copy(link)}
          >
            <Copy /> Copy link
          </ActionMenuItem>
        )}
        {canReload && (
          <>
            {(onPopOut || openUrl) && <ActionMenuSeparator />}
            <ActionMenuItem
              className="flex items-center gap-2 text-foreground disabled-state"
              onSelect={onReload}
              disabled={busy || editing}
            >
              <RotateCw /> Reload preview
            </ActionMenuItem>
          </>
        )}
      </ActionMenuContent>
    </ActionMenu>
  );
  const compact = compactActions || fullScreen;
  const collapse = onCollapse && !collapsed && (
    <IconButton
      size="icon-sm"
      label="Collapse preview"
      aria-expanded
      onClick={onCollapse}
    >
      <ChevronUp />
    </IconButton>
  );
  const windowControls = compact ? (
    <>
      {!fullScreen && viewControl}
      {collapse}
      {menu}
    </>
  ) : (
    <>
      {viewControl}
      {collapse}
      {onPopOut && (
        <IconButton
          size="icon-sm"
          label="Pop out preview with Markup"
          tooltip="Pop out"
          disabled={busy || editing}
          onClick={onPopOut}
        >
          <AppWindow />
        </IconButton>
      )}
      {openUrl && (
        <IconButton size="icon-sm" label="Open site in a new tab" asChild>
          <a href={openUrl} target="_blank" rel="noopener noreferrer">
            <ExternalLink />
          </a>
        </IconButton>
      )}
    </>
  );
  const hasWindowControls =
    (!fullScreen && !!viewControl) ||
    !!collapse ||
    (compact ? !!menu : !!onPopOut || !!openUrl);

  return (
    <header className="flex h-12 shrink-0 items-center gap-1 px-1.5 [container-type:inline-size]">
      {onCollapse && collapsed ? (
        // Collapsed, the whole bar is the way back.
        <RowButton
          aria-label="Expand preview"
          aria-expanded={false}
          className="h-8 min-w-0 flex-1 gap-2 px-2"
          onClick={onCollapse}
        >
          {where}
          {noteCount > 0 && (
            <span className="ml-auto shrink-0 text-label-sm text-muted-foreground">
              {noteCount} {noteCount === 1 ? "note" : "notes"}
            </span>
          )}
          <ChevronDown
            className={cn(
              "size-icon-md shrink-0 text-muted-foreground",
              !noteCount && "ml-auto"
            )}
          />
        </RowButton>
      ) : onCollapse ? (
        <div className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2">
          {where}
        </div>
      ) : fullScreen ? (
        <div className="mr-auto">{viewControl}</div>
      ) : (
        <div
          className="surface-inset mr-1 flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md pl-2.5 pr-0.5"
          title={[host, dimensions].filter(Boolean).join(" · ") || undefined}
        >
          {where}
          {!compact && (
            <span className="ml-auto flex shrink-0 items-center">
              {link && (
                <CopyButton size="icon-xs" label="Copy link" text={link} />
              )}
              {canReload && (
                <IconButton
                  size="icon-xs"
                  label="Reload preview"
                  disabled={busy || editing}
                  onClick={onReload}
                >
                  <RotateCw />
                </IconButton>
              )}
            </span>
          )}
        </div>
      )}
      {!collapsed && (
        // One raised control, its buttons joined by hairline seams like a
        // split button's halves.
        <div
          role="group"
          aria-label="Preview controls"
          className={cn(
            "flex h-8 shrink-0 items-stretch divide-x divide-edge overflow-hidden rounded-md border border-edge bg-fill-raised shadow-elev-control pointer-coarse:h-11",
            "[&>*]:h-auto [&>*]:min-w-8 [&>*]:rounded-none"
          )}
        >
          {markupControl}
          {hasWindowControls && windowControls}
        </div>
      )}
      {close}
    </header>
  );
}
