import { describe, expect, it } from "vitest";
import { defragCells, streamGridSize } from "./response-placeholder";

describe("streamGridSize", () => {
  it.each([0, 6, 7, 13, 14, 270, 390, 800, 1364])(
    "fits whole rows at %ipx, with at least two rows",
    (width) => {
      const { columns, rows, slots } = streamGridSize(width);
      expect(columns).toBe(Math.max(1, Math.floor(width / 7)));
      expect(rows).toBeGreaterThanOrEqual(2);
      expect(slots).toBe(columns * rows);
      expect(slots % columns).toBe(0);
      const cells = defragCells("stream", [], new Set(), slots, [], true);
      expect(cells).toHaveLength(slots);
      expect(new Set(cells.map((c) => c.slot)).size).toBe(slots);
      for (let row = 0; row < rows; row++) {
        expect(
          cells.filter((c) => Math.floor(c.slot / columns) === row)
        ).toHaveLength(columns);
      }
    }
  );
  it("adds a column only when a full block and gap fit", () => {
    expect(streamGridSize(279).columns).toBe(39);
    expect(streamGridSize(280).columns).toBe(40);
    expect(streamGridSize(800).rows).toBe(2);
  });
});
