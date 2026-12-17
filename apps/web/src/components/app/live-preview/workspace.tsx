import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Maximize, MessagesSquare, Minimize } from "lucide-react";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { ResizeHandle } from "@/components/ui/resize-handle";
import { cn } from "@/lib/utils";
import { PreviewPane } from "./preview-pane";
import type { PreviewTarget } from "./target";

const MIN_CHAT = 350;
const MIN_PREVIEW = 360;
const MIN_LABELED_TOOLBAR = 560;

// Both trees stay mounted across size changes. In a narrow workspace the
// preview docks under the agent heading, above the feed and composer.
export function PreviewWorkspace({
  target,
  agentName,
  running,
  onClose,
  children,
}: {
  target: PreviewTarget | null;
  agentName: string;
  running: boolean;
  onClose: () => void;
  children: (visible: boolean, compact: boolean) => ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const screenToggle = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState(0);
  const [size, setSize] = useState<number>();
  const [drag, setDrag] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const node = container.current;
    if (!node || !target) return;
    setCollapsed(false);
    setExpanded(false);
    const measure = () => {
      if (node.clientWidth) setWidth(node.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [target]);

  const narrow = width < MIN_CHAT + MIN_PREVIEW;
  const stacked = narrow || collapsed;
  const split = !!target && !stacked && !expanded;
  const fullScreen = !!target && narrow && expanded && !collapsed;
  const chat = !target || collapsed || !expanded;
  const max = width - MIN_PREVIEW;
  const initial = Math.max(MIN_CHAT, Math.round(width * 0.38));
  const clamp = (value: number) => Math.max(MIN_CHAT, Math.min(max, value));
  const chatWidth = clamp(drag ?? size ?? initial);

  function toggleFullScreen() {
    const changeLayout = () => {
      flushSync(() => setExpanded(!expanded));
      screenToggle.current?.focus({ preventScroll: true });
    };
    if (
      !document.startViewTransition ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      changeLayout();
      return;
    }
    document.startViewTransition(changeLayout);
  }

  return (
    <div
      ref={container}
      data-preview-fullscreen={fullScreen || undefined}
      className={cn("flex min-h-0 min-w-0 flex-1", stacked && "flex-col")}
    >
      {target && (
        <section
          key={target.previewId}
          aria-label="Live preview"
          className={cn(
            "relative m-2 flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-primary/line-strong bg-primary/tint",
            !collapsed && "motion-safe:animate-sheet-fade-in",
            fullScreen
              ? "mx-1 my-0 flex-1"
              : stacked
                ? "shrink-0"
                : "order-last flex-1",
            stacked &&
              !collapsed &&
              !fullScreen &&
              "h-[min(53%,max(112px,calc(100%-218px)))]"
          )}
          onKeyDown={(event) => {
            if (
              fullScreen &&
              event.key === "Escape" &&
              !event.defaultPrevented &&
              event.currentTarget.contains(event.target as Node)
            ) {
              event.stopPropagation();
              toggleFullScreen();
            }
          }}
        >
          <PreviewPane
            target={target}
            agentName={agentName}
            running={running}
            onClose={onClose}
            collapsed={collapsed}
            compactActions={
              narrow || (split && width - chatWidth < MIN_LABELED_TOOLBAR)
            }
            onCollapse={
              stacked && !fullScreen
                ? () => setCollapsed(!collapsed)
                : undefined
            }
            fullScreen={fullScreen}
            onPopOut={() => {
              setExpanded(false);
              setCollapsed(true);
            }}
            viewControl={
              collapsed ? null : fullScreen ? (
                <Button
                  ref={screenToggle}
                  size="sm"
                  className="mr-auto"
                  variant="ghost"
                  tone="primary"
                  onClick={toggleFullScreen}
                >
                  <Minimize /> Show chat
                </Button>
              ) : narrow ? (
                <IconButton
                  ref={screenToggle}
                  size="icon-sm"
                  label="Full screen"
                  onClick={toggleFullScreen}
                >
                  <Maximize />
                </IconButton>
              ) : (
                <IconButton
                  size="icon-sm"
                  label="Chat"
                  tooltip={expanded ? "Show chat" : "Hide chat"}
                  pressed={!expanded}
                  onClick={() => setExpanded(!expanded)}
                >
                  <MessagesSquare />
                </IconButton>
              )
            }
          />
        </section>
      )}
      <div
        className={cn(
          "relative flex min-h-0 min-w-0 flex-col",
          !chat && "hidden",
          !split && "flex-1"
        )}
        style={split ? { width: chatWidth } : undefined}
      >
        {children(chat, !!target && narrow && !collapsed && !fullScreen)}
        {split && (
          <ResizeHandle
            label="Resize chat and preview"
            min={MIN_CHAT}
            max={max}
            width={chatWidth}
            clamp={clamp}
            resetWidth={initial}
            dragging={drag !== null}
            grows="right"
            setDragWidth={setDrag}
            commit={setSize}
          />
        )}
      </div>
    </div>
  );
}
