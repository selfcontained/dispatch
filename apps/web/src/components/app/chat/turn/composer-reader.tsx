import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { motion, useIsPresent, useReducedMotion } from "framer-motion";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { IconButton } from "@/components/ui/icon-button";
import { Button } from "@/components/ui/button";
import { arrive, DURATION } from "./motion";
import type { Panel } from "./composer-activity-context";

// Lay out the reader at its natural height behind a moving clip. Only the
// clip animates. Neither scroll position depends on an intermediate frame.
export function ComposerReader({
  panel,
  positions,
  close,
  children,
}: {
  panel: Panel;
  positions: Record<Panel, number | null>;
  close: () => void;
  children: ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [jump, setJump] = useState<"Latest" | "Start" | null>(null);
  const present = useIsPresent();
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    const box = frame.current!;
    const viewport = window.visualViewport;
    // The app header and drawer chrome can clip the reader even when the
    // visual viewport still has room above it.
    const surface = box.closest("[data-chat-surface]")!;
    const fit = () => {
      const available =
        box.parentElement!.getBoundingClientRect().top -
        Math.max(
          viewport?.offsetTop ?? 0,
          surface.getBoundingClientRect().top
        ) -
        48;
      const limit = Math.min(
        (viewport?.height ?? window.innerHeight) * 0.4,
        448,
        available
      );
      box.style.setProperty("--reader-height", Math.max(32, limit) + "px");
      setHeight(box.firstElementChild!.getBoundingClientRect().height);
    };
    fit();
    const layout = new ResizeObserver(fit);
    layout.observe(surface);
    layout.observe(box.firstElementChild!);
    layout.observe(box.closest("form")!);
    viewport?.addEventListener("resize", fit);
    viewport?.addEventListener("scroll", fit);
    return () => {
      layout.disconnect();
      viewport?.removeEventListener("resize", fit);
      viewport?.removeEventListener("scroll", fit);
    };
  }, []);
  useLayoutEffect(() => {
    const node = scroll.current!;
    const measure = () => {
      const atEnd = node.scrollHeight - node.scrollTop - node.clientHeight < 3;
      positions[panel] = atEnd ? null : node.scrollTop;
      setJump(
        node.scrollHeight <= node.clientHeight + 2
          ? null
          : atEnd
            ? "Start"
            : "Latest"
      );
    };
    const restore = () => {
      node.scrollTop = positions[panel] ?? node.scrollHeight;
      measure();
    };
    restore();
    const observer = new ResizeObserver(restore);
    observer.observe(node);
    observer.observe(node.firstElementChild!);
    node.addEventListener("scroll", measure);
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", measure);
    };
  }, [panel, positions]);
  useLayoutEffect(() => {
    frame.current!.inert = !present;
  }, [present]);
  return (
    <motion.div
      ref={frame}
      data-composer-reader=""
      className="absolute -inset-x-px bottom-full z-sticky overflow-clip rounded-t-lg bg-background shadow-lg"
      initial={{ height: 0 }}
      animate={{ height }}
      exit={{ height: 0 }}
      transition={
        reduced
          ? { duration: 0 }
          : arrive(present ? DURATION.slow : DURATION.base)
      }
    >
      <div className="absolute inset-x-0 top-0 rounded-t-lg border border-border">
        <div className="flex items-center gap-3 border-b border-border-subtle bg-card px-3 py-1.5 text-label-sm">
          <span className="mr-auto font-medium">
            {panel === "tools" ? "Activity" : "Progress output"}
          </span>
          {jump && (
            <Button
              type="button"
              variant="link"
              size="inline"
              className="text-primary no-underline"
              onClick={() => {
                const node = scroll.current!;
                node.scrollTop = jump === "Latest" ? node.scrollHeight : 0;
              }}
            >
              {jump === "Latest" ? <ArrowDown /> : <ArrowUp />}
              {jump}
            </Button>
          )}
          <IconButton size="icon-xs" label="Close details" onClick={close}>
            <X />
          </IconButton>
        </div>
        <div
          key={panel}
          ref={scroll}
          tabIndex={0}
          role="region"
          aria-label={
            panel === "tools" ? "Commands and tools" : "Progress output"
          }
          className="max-h-[var(--reader-height)] overflow-auto overscroll-contain px-3 py-3 text-body-md [overflow-anchor:none] [overflow-wrap:anywhere] focus-ring-inset md:px-4"
        >
          <motion.div
            initial={reduced ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={arrive(DURATION.fast)}
          >
            {children}
          </motion.div>
        </div>
      </div>
    </motion.div>
  );
}
