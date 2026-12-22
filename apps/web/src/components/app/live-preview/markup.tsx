import { useEffect, useRef, useState, type PointerEvent } from "react";
import { IconButton } from "@/components/ui/icon-button";
import { createClientId } from "@/lib/client-id";
import { seatClasses } from "@/lib/agent-seat";
import { cn } from "@/lib/utils";
import { connectInspector, type Point, type Rect } from "./inspect";
import type { PreviewNote } from "./feedback";
import { captureSelection } from "./screenshot";

function local(event: PointerEvent<HTMLDivElement>) {
  const bounds = event.currentTarget.getBoundingClientRect();
  return {
    x: Math.min(bounds.width, Math.max(0, event.clientX - bounds.left)),
    y: Math.min(bounds.height, Math.max(0, event.clientY - bounds.top)),
  };
}

function rectangle(start: Point, end: Point): Rect {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  };
}

function highlight(rect: Rect) {
  return { left: rect.x, top: rect.y, width: rect.width, height: rect.height };
}

export function PreviewMarkup({
  frame,
  origin,
  view,
  notes,
  editor,
  disabled,
  screenshotLimit,
  onPicking,
  onEdit,
  onReady,
  onExit,
}: {
  frame: HTMLIFrameElement;
  origin: string;
  view: number;
  notes: PreviewNote[];
  editor: PreviewNote | null;
  disabled: boolean;
  screenshotLimit: boolean;
  onPicking: (picking: boolean) => void;
  onEdit: (note: PreviewNote) => void;
  onReady: (ready: boolean) => void;
  onExit: () => void;
}) {
  const inspector = useRef<ReturnType<typeof connectInspector>>();
  const layer = useRef<HTMLDivElement>(null);
  const drag = useRef<(Point & { pointerId: number }) | null>(null);
  const [box, setBox] = useState<Rect | null>(null);
  const picking = useRef(false);
  const revision = useRef(0);
  const blocked = disabled || !!editor;

  useEffect(() => {
    // A keyboard resize can remount the layer while a user is typing.
    if (!document.activeElement?.matches("input, textarea, [contenteditable]"))
      layer.current?.focus({ preventScroll: true });
    // A touch selection opens the editor on pointerup. Suppress the
    // compatibility click that could otherwise hit its Save/Cancel buttons.
    const surface = layer.current;
    const preventClick = (event: TouchEvent) => {
      if (event.cancelable) event.preventDefault();
    };
    surface?.addEventListener("touchend", preventClick, { passive: false });
    const connection = connectInspector(frame, origin, () => onReady(true));
    inspector.current = connection;
    return () => {
      surface?.removeEventListener("touchend", preventClick);
      inspector.current = undefined;
      picking.current = false;
      connection.close();
      onReady(false);
      onPicking(false);
    };
  }, [frame, origin, onReady, onPicking]);

  function clearBox() {
    revision.current++;
    setBox(null);
  }

  async function select(start: Point, end: Point) {
    const surface = layer.current;
    const connection = inspector.current;
    if (blocked || !surface || !connection || picking.current) return;
    const width = surface.clientWidth;
    const height = surface.clientHeight;
    if (!width || !height) return;
    const bounds = rectangle(start, end);
    const area = bounds.width > 5 && bounds.height > 5;
    const point = area
      ? { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
      : start;
    const rev = ++revision.current;
    picking.current = true;
    onPicking(true);
    // Sample both at release, before an editor or on-screen keyboard can
    // resize the page. Hovering only requests the element's bounding box.
    const viewport = { width, height };
    const selection = area ? bounds : { ...start, width: 0, height: 0 };
    // The proxy injects the capture helper into every preview page, so a
    // frame without it is one whose CSP refused the script.
    const canCapture = connection.canCapture;
    const [context, screenshot] = await Promise.all([
      connection.pick(point, true).catch(() => null),
      canCapture && !screenshotLimit
        ? captureSelection(connection.capture, viewport, selection)
        : null,
    ]);
    if (connection !== inspector.current) return;
    picking.current = false;
    onPicking(false);
    setBox(null);
    if (rev !== revision.current) return;
    const rect = area
      ? bounds
      : (context?.rect ?? { ...start, width: 0, height: 0 });
    const left = Math.max(0, Math.min(width, rect.x));
    const top = Math.max(0, Math.min(height, rect.y));
    onEdit({
      kind: area ? "area" : context?.element ? "element" : "point",
      number: (notes.at(-1)?.number ?? 0) + 1,
      id: createClientId(),
      note: "",
      view,
      context,
      viewport,
      screenshot: screenshot ?? undefined,
      captureIssue:
        screenshot || screenshotLimit
          ? undefined
          : canCapture
            ? "failed"
            : "blocked",
      x: left / width,
      y: top / height,
      width: Math.max(0, Math.min(width, rect.x + rect.width) - left) / width,
      height:
        Math.max(0, Math.min(height, rect.y + rect.height) - top) / height,
    });
  }

  return (
    <>
      <div
        ref={layer}
        tabIndex={blocked ? -1 : 0}
        role="button"
        aria-label="Mark preview. Press Enter to add a centered note."
        aria-disabled={blocked}
        className={cn(
          "absolute inset-0 touch-none select-none overflow-hidden focus-ring-inset",
          !blocked && "cursor-crosshair"
        )}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !blocked) {
            event.stopPropagation();
            onExit();
            return;
          }
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          const center = {
            x: event.currentTarget.clientWidth / 2,
            y: event.currentTarget.clientHeight / 2,
          };
          void select(center, center);
        }}
        onPointerDown={(event) => {
          if (blocked || event.button !== 0 || !event.isPrimary) return;
          clearBox();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { ...local(event), pointerId: event.pointerId };
        }}
        onPointerMove={(event) => {
          if (blocked || !event.isPrimary) return;
          const point = local(event);
          if (drag.current) {
            setBox(rectangle(drag.current, point));
          } else {
            const rev = ++revision.current;
            void inspector.current?.pick(point, false).then((result) => {
              if (rev === revision.current) setBox(result?.rect ?? null);
            });
          }
        }}
        onPointerLeave={() => {
          if (!drag.current && !picking.current) clearBox();
        }}
        onLostPointerCapture={() => {
          if (drag.current) {
            drag.current = null;
            clearBox();
          }
        }}
        onPointerUp={(event) => {
          const start = drag.current;
          if (event.pointerId !== start?.pointerId) return;
          drag.current = null;
          void select(start, local(event));
        }}
      >
        {box && (
          <div
            className="pointer-events-none absolute border-2 border-primary bg-primary/tint"
            style={highlight(box)}
          />
        )}
      </div>
      {[
        ...notes.filter((note) => note.id !== editor?.id),
        ...(editor ? [editor] : []),
      ]
        .filter((note) => note.view === view)
        .map((note) => {
          const seat = seatClasses(note.number);
          return (
            <div key={note.id} className="pointer-events-none absolute inset-0">
              {note.width > 0 && note.height > 0 && (
                <div
                  className="absolute border-2"
                  style={{
                    top: `${note.y * 100}%`,
                    left: `${note.x * 100}%`,
                    width: `${note.width * 100}%`,
                    height: `${note.height * 100}%`,
                    borderColor: seat.color,
                    background: `${seat.color}20`,
                  }}
                />
              )}
              <IconButton
                size="icon-xs"
                className={cn(
                  "pointer-events-auto absolute rounded-full text-seat-foreground shadow-elev-control",
                  seat.chip
                )}
                style={{
                  top: `clamp(0px, calc(${note.y * 100}% - 26px), 100% - 24px)`,
                  left: `clamp(0px, calc(${note.x * 100}% - 10px), 100% - 24px)`,
                }}
                tooltip={note.note}
                label={`Edit note ${note.number}`}
                onClick={() => onEdit(note)}
                disabled={blocked}
              >
                {note.number}
              </IconButton>
            </div>
          );
        })}
    </>
  );
}
