import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { motion, useIsPresent, useReducedMotion } from "framer-motion";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { IconButton } from "@/components/ui/icon-button";
import { Button } from "@/components/ui/button";
import { arrive, DURATION } from "./motion";
import type { Panel } from "./composer-activity-context";

// CSS owns the natural height and viewport cap. Grid rows animate the clip
// without freezing a streamed response at a measured pixel height.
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
  const [jump, setJump] = useState<"Latest" | "Start" | null>(null);
  const present = useIsPresent();
  const reduced = useReducedMotion();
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
      className="grid min-h-0 -mx-2 -mt-2 overflow-hidden rounded-t-[calc(theme(borderRadius.lg)-1px)] bg-background md:-mx-3"
      initial={{ gridTemplateRows: "0fr" }}
      animate={{ gridTemplateRows: "1fr" }}
      exit={{ gridTemplateRows: "0fr" }}
      transition={
        reduced
          ? { duration: 0 }
          : arrive(present ? DURATION.slow : DURATION.base)
      }
    >
      <div className="min-h-0 overflow-hidden">
        <div className="flex max-h-[min(40dvh,28rem)] min-h-0 h-full flex-col">
          <div className="flex shrink-0 items-center gap-3 border-b border-border-subtle bg-card px-3 py-1.5 text-label-sm">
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
            className="min-h-0 overflow-auto overscroll-contain px-3 py-3 text-body-md [overflow-anchor:none] [overflow-wrap:anywhere] focus-ring-inset md:px-4"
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
      </div>
    </motion.div>
  );
}
