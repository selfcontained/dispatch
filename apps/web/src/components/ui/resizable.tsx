import { useEffect, useRef } from "react";
import * as ResizablePrimitive from "react-resizable-panels";

import { lockPageForDrag } from "@/components/ui/resize-handle";
import { cn } from "@/lib/utils";

// The same grab sizes as every other resize edge (see resize-handle.tsx):
// 12px for a mouse, 28px on a touch screen. The library hit-tests the
// divider itself, so the size is set here rather than with a pseudo-element.
const RESIZE_TARGET_MINIMUM_SIZE = { fine: 12, coarse: 28 };

function ResizablePanelGroup({
  className,
  ...props
}: React.ComponentProps<typeof ResizablePrimitive.Group>) {
  return (
    <ResizablePrimitive.Group
      resizeTargetMinimumSize={RESIZE_TARGET_MINIMUM_SIZE}
      className={cn(
        "flex h-full w-full data-[orientation=vertical]:flex-col",
        className
      )}
      {...props}
    />
  );
}

const ResizablePanel = ResizablePrimitive.Panel;

/**
 * Turns page text selection off while the divider is dragged. The library
 * prevents the pointerdown, which iPadOS Safari ignores for a trackpad drag;
 * it marks the drag with data-separator="active", so this follows that.
 */
function useLockPageWhileDragging(ref: React.RefObject<HTMLDivElement>): void {
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let unlock: (() => void) | null = null;
    const sync = () => {
      const dragging = element.getAttribute("data-separator") === "active";
      if (dragging && !unlock) unlock = lockPageForDrag();
      else if (!dragging && unlock) {
        unlock();
        unlock = null;
      }
    };
    const observer = new MutationObserver(sync);
    observer.observe(element, {
      attributes: true,
      attributeFilter: ["data-separator"],
    });
    return () => {
      observer.disconnect();
      unlock?.();
    };
  }, [ref]);
}

// Shown while the divider is hovered, dragged or focused (the library's
// data-separator states), hidden otherwise. Neutral, not the accent: blue
// already means a connected agent.
const SHOWN_WITH_DIVIDER = cn(
  "opacity-0 transition-opacity",
  "group-data-[separator=hover]/divider:opacity-100",
  "group-data-[separator=active]/divider:opacity-100",
  "group-focus-visible/divider:opacity-100"
);

/**
 * The divider between two panels, drawn like every other resize edge: a
 * hairline at rest; hovered, dragged or focused, a 3px line and a grip.
 */
function ResizableHandle({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ResizablePrimitive.Separator> & {
  children?: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLockPageWhileDragging(ref);
  return (
    <ResizablePrimitive.Separator
      elementRef={ref}
      className={cn(
        "group/divider relative flex w-px items-center justify-center bg-border outline-none touch-none select-none",
        className
      )}
      {...props}
    >
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-0 left-1/2 z-sticky w-[3px] -translate-x-1/2 bg-muted-foreground/line-strong",
          "group-focus-visible/divider:bg-muted-foreground",
          SHOWN_WITH_DIVIDER
        )}
      />
      <div
        aria-hidden
        data-testid="resize-handle-grip"
        className={cn(
          "pointer-events-none absolute left-1/2 top-1/2 z-sticky h-10 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-muted-foreground",
          SHOWN_WITH_DIVIDER
        )}
      />
      {children}
    </ResizablePrimitive.Separator>
  );
}

export { ResizablePanelGroup, ResizablePanel, ResizableHandle };
