import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useRef,
} from "react";

import { cn } from "@/lib/utils";

/** How far one arrow press moves a resize handle; Shift moves it further. */
export const RESIZE_KEYBOARD_STEP_PX = 16;
export const RESIZE_KEYBOARD_BIG_STEP_PX = 64;

type ResizeHandleProps = {
  /** The panel's current width, already clamped. */
  width: number;
  min: number;
  max: number;
  /** Clamps a candidate width to what the panel allows. */
  clamp: (width: number) => number;
  /**
   * Which way the panel grows as the handle moves: a panel on the right edge
   * grows leftward, one on the left edge grows rightward.
   */
  grows: "left" | "right";
  /** The width mid-drag, or null when the drag ends. */
  setDragWidth: (width: number | null) => void;
  /** Saves a final width: on release, a key press, or a reset. */
  commit: (width: number) => void;
  /** The width a double-click goes back to. */
  resetWidth: number;
  dragging: boolean;
  label: string;
  "data-testid"?: string;
};

/**
 * Where each part sits, by the panel edge the handle is on. A panel that
 * grows rightward has its handle on its right edge, and the reverse.
 *
 * The hit area straddles the edge, reaching mostly outward so it stays
 * clear of the panel's own controls and scrollbar: 12px for a mouse (3px
 * inside), 28px on a touch screen (11px inside).
 */
const EDGE = {
  right: {
    hit: "right-0 translate-x-3/4 pointer-coarse:translate-x-[60%]",
    highlight: "rounded-r-lg border-r-[3px]",
    grip: "right-0 translate-x-1/2",
  },
  left: {
    hit: "left-0 -translate-x-3/4 pointer-coarse:-translate-x-[60%]",
    highlight: "rounded-l-lg border-l-[3px]",
    grip: "left-0 -translate-x-1/2",
  },
} as const;

// Shown while the handle is hovered, dragged or keyboard-focused; the
// handle is their `peer`, so they are its following siblings.
const SHOWN_WITH_HANDLE = cn(
  "opacity-0 transition-opacity",
  "peer-hover/resize:opacity-100",
  "peer-data-[dragging]/resize:opacity-100",
  "peer-focus-visible/resize:opacity-100"
);

function preventSelection(event: Event): void {
  event.preventDefault();
}

/**
 * Turns text selection off for the whole page while a drag is in progress
 * and puts the resize cursor everywhere, so the pointer running ahead of the
 * handle neither selects what it crosses nor flickers. Preventing the
 * pointerdown is not enough: iPadOS Safari starts a selection from a
 * trackpad drag regardless. Returns the undo.
 */
export function lockPageForDrag(): () => void {
  const { style } = document.body;
  const previous = {
    userSelect: style.userSelect,
    webkitUserSelect: style.webkitUserSelect,
    cursor: style.cursor,
  };
  style.userSelect = "none";
  style.webkitUserSelect = "none";
  style.cursor = "col-resize";
  window.getSelection()?.removeAllRanges();
  document.addEventListener("selectstart", preventSelection);
  return () => {
    style.userSelect = previous.userSelect;
    style.webkitUserSelect = previous.webkitUserSelect;
    style.cursor = previous.cursor;
    document.removeEventListener("selectstart", preventSelection);
  };
}

/**
 * A panel's edge, dragged (mouse, pen, touch) or stepped with the arrow keys
 * to resize it. The arrow pointing the way the panel grows widens it; Home
 * and End go to the minimum and maximum, and a double-click resets it. A drag
 * keeps its width in the caller's transient state and commits once on
 * release, so a drag is one storage write, not one per pointer move.
 */
export function ResizeHandle({
  width,
  min,
  max,
  clamp,
  grows,
  setDragWidth,
  commit,
  resetWidth,
  dragging,
  label,
  "data-testid": testId,
}: ResizeHandleProps): JSX.Element {
  const edge = EDGE[grows];
  const direction = grows === "left" ? -1 : 1;
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    width: number;
  } | null>(null);
  const unlockRef = useRef<(() => void) | null>(null);
  const unlock = () => {
    unlockRef.current?.();
    unlockRef.current = null;
  };
  // Unmounted mid-drag (the panel closed under the pointer): give the page
  // its selection back.
  useEffect(() => unlock, []);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    // No text selection, and no native drag of whatever is under the edge.
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: width,
      width,
    };
    unlock();
    unlockRef.current = lockPageForDrag();
    setDragWidth(width);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.width = clamp(
      drag.startWidth + direction * (event.clientX - drag.startX)
    );
    setDragWidth(drag.width);
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    unlock();
    commit(drag.width);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey
      ? RESIZE_KEYBOARD_BIG_STEP_PX
      : RESIZE_KEYBOARD_STEP_PX;
    const wider = grows === "left" ? "ArrowLeft" : "ArrowRight";
    const narrower = grows === "left" ? "ArrowRight" : "ArrowLeft";
    let next: number | null = null;
    if (event.key === wider) next = width + step;
    else if (event.key === narrower) next = width - step;
    else if (event.key === "Home") next = min;
    else if (event.key === "End") next = max;
    if (next === null) return;
    event.preventDefault();
    commit(next);
  };

  // Absolutely placed against the panel's box, so the panel (or a wrapper
  // the same size) must be positioned and must not clip its edges. The
  // highlight is a thick border the shape of the panel, drawn over its own,
  // so it follows the rounded corners and moves nothing inside. Neutral, not
  // the accent: blue already means a connected agent.
  return (
    <>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={width}
        tabIndex={0}
        data-testid={testId}
        data-dragging={dragging ? "" : undefined}
        className={cn(
          "peer/resize absolute inset-y-0 z-sticky w-3 cursor-col-resize touch-none select-none outline-none pointer-coarse:w-7",
          edge.hit
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        onKeyDown={onKeyDown}
        onDoubleClick={() => commit(resetWidth)}
      />
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-0 z-sticky border-muted-foreground/line-strong",
          "peer-focus-visible/resize:border-muted-foreground",
          edge.highlight,
          SHOWN_WITH_HANDLE
        )}
      />
      <div
        aria-hidden
        data-testid="resize-handle-grip"
        className={cn(
          "pointer-events-none absolute top-1/2 z-sticky h-10 w-1.5 -translate-y-1/2 rounded-full bg-muted-foreground",
          edge.grip,
          SHOWN_WITH_HANDLE
        )}
      />
    </>
  );
}
