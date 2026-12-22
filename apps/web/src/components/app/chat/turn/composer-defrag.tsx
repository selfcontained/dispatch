import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useReducedMotion } from "framer-motion";
import type { Trace } from "./contracts";
import type { ActivityCategory } from "./activity-category";
import {
  ACTIVITY_LABELS,
  DefragBlocks,
  defragHistory,
  useResponsePieces,
} from "./response-placeholder";

export function ComposerDefrag({
  seed,
  trace,
  textLength,
}: {
  seed: string;
  trace: Trace;
  textLength: number;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(0);
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    const node = grid.current!;
    const measure = () =>
      setColumns(Math.max(5, Math.floor(node.clientWidth / 6)));
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, []);
  const { pieces, arrivalKeys } = useResponsePieces(
    trace.steps,
    textLength,
    trace.lastProgressAt,
    !!reduced
  );
  const cells = useMemo(
    () =>
      columns
        ? defragHistory(
            seed,
            pieces.map((piece) => piece.category),
            undefined,
            columns * 2
          ).cells
        : [],
    [pieces, columns, seed]
  );
  return (
    <div
      ref={grid}
      className="composer-defrag"
      data-glow="halo-soft"
      aria-hidden="true"
      style={{ backgroundSize: `${100 / (columns || 1)}% 6px` }}
      onPointerMove={(event) => {
        const category = (event.target as Element).closest<HTMLElement>(
          "[data-category]"
        )?.dataset.category as ActivityCategory | undefined;
        event.currentTarget.title = category ? ACTIVITY_LABELS[category] : "";
      }}
    >
      <DefragBlocks
        key={columns}
        columns={columns}
        pitch={6}
        cellSize="4px"
        cells={cells}
        pieces={pieces}
        arrivalKeys={reduced ? undefined : arrivalKeys}
      />
    </div>
  );
}
