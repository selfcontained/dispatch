import type { ReactNode } from "react";
import {
  AppWindow,
  ChevronDown,
  ChevronUp,
  Ellipsis,
  ExternalLink,
  Monitor,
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
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { RowButton } from "@/components/ui/row-button";
import { Hint } from "@/components/ui/tooltip";
export function PreviewToolbar({
  title,
  host,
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
  const label = (
    <span className="min-w-0">
      <span className="flex items-center gap-1.5 text-body-sm font-semibold text-primary">
        <Monitor className="size-icon-md shrink-0 [@container(max-width:315px)]:hidden" />
        Preview
        {onCollapse &&
          (collapsed ? (
            <ChevronDown className="size-icon-sm" />
          ) : (
            <ChevronUp className="size-icon-sm" />
          ))}
      </span>
      <span className="block truncate text-label-sm" title={host}>
        {title === "Preview" ? host : title}
        {!onCollapse && title !== "Preview" && host && (
          <span className="text-muted-foreground"> · {host}</span>
        )}
      </span>
    </span>
  );
  return (
    <header className="flex min-h-12 shrink-0 items-center gap-1 px-1.5 [container-type:inline-size]">
      {onCollapse ? (
        <RowButton
          aria-label={collapsed ? "Expand preview" : "Collapse preview"}
          aria-expanded={!collapsed}
          className="min-w-0 flex-1 px-1.5"
          onClick={onCollapse}
        >
          {label}
          {collapsed && noteCount > 0 && (
            <span className="ml-auto shrink-0 text-label-sm">
              {noteCount} {noteCount === 1 ? "note" : "notes"}
            </span>
          )}
        </RowButton>
      ) : (
        !fullScreen && <div className="min-w-0 flex-1 pl-1.5">{label}</div>
      )}
      {viewControl}
      {!collapsed && markupControl}
      {compactActions && !collapsed ? (
        <>
          {(onPopOut || openUrl || canReload) && (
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
          )}
          {close}
        </>
      ) : (
        <>
          {onPopOut && (
            <Hint label="Open a Dispatch window with Markup">
              <Button
                variant="ghost"
                size="sm"
                aria-label="Pop out preview with Markup"
                disabled={busy || editing}
                onClick={onPopOut}
              >
                <AppWindow /> Pop out
              </Button>
            </Hint>
          )}
          {!collapsed && (
            <>
              {openUrl && (
                <Hint label="Open site in a new tab">
                  <Button variant="ghost" size="sm" asChild>
                    <a
                      href={openUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label="Open site in a new tab"
                    >
                      <ExternalLink /> Open site
                    </a>
                  </Button>
                </Hint>
              )}
              {canReload && (
                <IconButton
                  size="icon-sm"
                  label="Reload preview"
                  disabled={busy || editing}
                  onClick={onReload}
                >
                  <RotateCw />
                </IconButton>
              )}
            </>
          )}
          {close}
        </>
      )}
    </header>
  );
}
