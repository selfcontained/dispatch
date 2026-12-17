// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { turnEntry } from "@/test-utils/blocks";
import { BackgroundActivity } from "./background-activity";
import { miniCells } from "./mini-defrag";
import type { ActivityCategory } from "./activity-category";
import type { DefragCell } from "./response-placeholder";

afterEach(cleanup);

it("keeps the latest 65 pieces grouped through repeated fills, including a writing burst", () => {
  const events: ActivityCategory[] = [
    ...Array(49).fill("read"),
    ...Array(16).fill("write"),
    "checks",
    ...Array(51).fill("git"),
    ...Array(24).fill("write"),
  ];
  let cells: DefragCell[] = [];
  for (let n = 0; n <= events.length; n++) {
    const feed = events.slice(0, n);
    const next = miniCells("turn", feed, cells);
    expect(next).toHaveLength(65);
    expect(new Set(next.map((c) => c.slot)).size).toBe(65);
    const packed = next
      .filter((c) => c.category)
      .sort((a, b) => a.slot - b.slot);
    const window = feed.slice(-65);
    expect(packed.map((c) => c.category)).toEqual(
      [...new Set(feed)].flatMap((k) => window.filter((c) => c === k))
    );
    expect(packed.map((c) => c.step).sort((a, b) => a! - b!)).toEqual(
      window.map((_, i) => n - window.length + i)
    );
    if (n > 65) {
      for (const { id, step } of cells) {
        if (step! >= n - 65) expect(next[id]!.step).toBe(step);
      }
    }
    if (n === 66) {
      expect(packed.filter((c) => c.category === "write")).toHaveLength(16);
      expect(
        next.filter((c, i) => c.slot !== cells[i]!.slot).length
      ).toBeLessThanOrEqual(4);
    }
    cells = next;
  }
});

it("handles opening mid-turn and a step being reclassified without losing block identities", () => {
  const sequence: ActivityCategory[] = Array(170).fill("think");
  const first = miniCells("a", sequence);
  sequence[166] = "browser";
  const next = miniCells("a", sequence, first);
  expect(
    next.filter((c) => c.category === "browser").map((c) => c.step)
  ).toEqual([166]);
  expect(next.map((c) => c.id)).toEqual(first.map((c) => c.id));
  expect(
    next.filter((c, i) => c.slot !== first[i]!.slot).length
  ).toBeLessThanOrEqual(2);
});

it("keeps the background grid through inspection, but resets it for the next turn", () => {
  const show = (id: string, open: boolean, text: string) => {
    const entry = turnEntry({
      id,
      turn: {
        settled: false,
        trace: { startedAt: new Date().toISOString(), steps: [] },
        result: { streaming: true, text },
      },
    });
    return <BackgroundActivity entry={entry} open={open} onToggle={() => {}} />;
  };
  const view = render(show("first", false, "a".repeat(250)));
  const row = screen.getByRole("button", { name: "Inspect background turn" });
  const grid = row.querySelector(".dispatch-defrag-mini");
  expect(grid?.querySelectorAll('[data-category="write"]')).toHaveLength(1);
  view.rerender(show("first", true, "a".repeat(500)));
  expect(
    screen
      .getByRole("button", { name: "Close background turn" })
      .querySelector(".dispatch-defrag-mini")
  ).toBe(grid);
  expect(grid?.querySelectorAll('[data-category="write"]')).toHaveLength(2);
  view.rerender(show("second", false, ""));
  expect(
    view.container.querySelectorAll('[data-category="write"]')
  ).toHaveLength(0);
  expect(
    view.container.querySelectorAll('[data-category="think"]')
  ).toHaveLength(1);
});
