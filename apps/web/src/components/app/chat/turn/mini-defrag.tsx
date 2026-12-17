import { useState } from "react";
import type { Trace } from "./contracts";
import type { ActivityCategory } from "./activity-category";
import {
  DefragBlocks,
  defragHistory,
  type DefragCell,
  useResponsePieces,
} from "./response-placeholder";

const CAPACITY = 13 * 5;

/**
 * At capacity keep a moving window in first-seen color order. Reuse the
 * oldest blocks for arrivals. Leave every still-matching square in place
 * so inserting one block doesn't animate the entire packed grid.
 */
export function miniCells(
  seed: string,
  categories: ActivityCategory[],
  previous: DefragCell[] = []
): DefragCell[] {
  if (categories.length <= CAPACITY) {
    return defragHistory(seed, categories, new Set(), CAPACITY, [], true).cells;
  }

  const start = categories.length - CAPACITY;
  const order = new Set(categories);
  const window = categories.slice(start);
  const slots = [...order].flatMap((kind) => window.filter((c) => c === kind));
  const free = new Set(slots.keys());

  const known = new Set(previous.map((cell) => cell.step));
  const arrivals = window
    .map((_, i) => start + i)
    .filter((i) => !known.has(i))
    .values();
  const cells = Array.from({ length: CAPACITY }, (_, id): DefragCell => {
    const old = previous[id];
    const step =
      old?.step !== undefined &&
      old.step >= start &&
      old.step < categories.length
        ? old.step
        : arrivals.next().value!;
    const category = categories[step]!;
    // Recycle only evicted identities. Even a moving square keeps its step.
    const slot = old?.slot ?? id;
    if (old?.step === step && slots[slot] === category) free.delete(slot);
    return { id, slot, step, category, rest: category };
  });
  const movers = cells.filter((cell) => free.has(cell.slot));
  for (const cell of movers) {
    const slot = [...free].find((i) => slots[i] === cell.category)!;
    cell.slot = slot;
    free.delete(slot);
  }
  return cells;
}

export function MiniDefrag({
  seed,
  trace,
  textLength,
}: {
  seed: string;
  trace: Trace;
  textLength: number;
}) {
  const { pieces, arrivalKeys } = useResponsePieces(
    trace.steps,
    textLength,
    trace.lastProgressAt
  );
  const [layout, setLayout] = useState(() => ({
    pieces,
    cells: miniCells(
      seed,
      pieces.map((p) => p.category)
    ),
  }));
  if (layout.pieces !== pieces) {
    setLayout({
      pieces,
      cells: miniCells(
        seed,
        pieces.map((p) => p.category),
        layout.cells
      ),
    });
  }
  return (
    <span
      className="dispatch-defrag-mini"
      data-testid="harness-turn-live"
      data-glow="halo-soft"
      aria-hidden="true"
    >
      <DefragBlocks
        cells={layout.cells}
        pieces={pieces}
        pitch={3}
        cellSize="2px"
        arrivalKeys={arrivalKeys}
      />
    </span>
  );
}
