import { describe, expect, it } from "vitest";
import {
  beforeIdFor, cardInsertIndex, cellShifts, edgeScrollSpeed, moveChampion, pickTier, previewOrders, rowsFor,
  tierOffsets, type TierGrid,
} from "./tierDrag";
import type { TierChampion } from "./types";

/** A tier with 3 columns of 100x36 cells, 6px gaps, starting at (200, 10); its row spans y 0..100. */
const grid = (tier: string, ids: number[], top = 0, extra: Partial<TierGrid> = {}): TierGrid => ({
  tier,
  x0: 200,
  y0: top + 10,
  cols: 3,
  cellW: 100,
  cellH: 36,
  gapX: 6,
  gapY: 6,
  top,
  bottom: top + 20 + rowsFor(ids.length, 3) * 42,
  left: 0,
  right: 520,
  ids,
  collapsed: false,
  ...extra,
});

describe("insert index", () => {
  // Six slots (the dragged card plus 5 others), 3 per row. Slot pitch is 106 x 42; a card takes a
  // neighbour's slot once an edge passes that neighbour's middle: just over 56px across, 24px down.
  const g = grid("本命", [1, 2, 3, 4, 5, 6]);
  const n = 5;
  /** Index for a card whose top-left is (cx, cy), held 80px in from its left edge. */
  const at = (cx: number, cy: number, prev: number | null, gg = g, nn = n) =>
    cardInsertIndex(gg, nn, cx + 80, cy + 18, cx, cy, prev);

  it("stays put however the card is held, until an edge passes a neighbour's middle", () => {
    // Slot 1 sits at (306, 10). Grabbing the right side no longer swaps on pickup.
    expect(at(306, 10, 1)).toBe(1);
    expect(at(306 + 55, 10, 1)).toBe(1);
    expect(at(306 + 57, 10, 1)).toBe(2);
    expect(at(306 - 55, 10, 1)).toBe(1);
    expect(at(306 - 57, 10, 1)).toBe(0);
    expect(at(306, 10 + 23, 1)).toBe(1);
    expect(at(306, 10 + 25, 1)).toBe(4);
  });

  it("goes two slots over only past the second neighbour's middle", () => {
    expect(at(200 + 161, 10, 0)).toBe(1);
    expect(at(200 + 163, 10, 0)).toBe(2);
  });

  it("does not flip back on a small move the other way", () => {
    expect(at(306 + 52, 10, 2)).toBe(2);
    expect(at(306 + 40, 10, 2)).toBe(1);
  });

  it("takes the nearest slot when it enters the tier", () => {
    expect(at(355, 10, null)).toBe(1);
    expect(at(360, 10, null)).toBe(2);
    // A stale index past the end counts as entering.
    expect(at(355, 10, 9)).toBe(1);
  });

  it("clamps past the last cell and sends the label column, bottom padding and folded tiers to the end", () => {
    expect(at(500, 60, null)).toBe(5);
    expect(cardInsertIndex(g, n, 40, 20, -40, 2, 1)).toBe(5);
    expect(cardInsertIndex(g, n, 300, 400, 220, 382, 1)).toBe(5);
    expect(at(306, 10, 1, { ...g, collapsed: true })).toBe(5);
    expect(at(220, 10, null, grid("勉強", []), 0)).toBe(0);
  });
});

describe("make-way preview", () => {
  const grids = [grid("本命", [1, 2, 3]), grid("愛角", [4, 5, 6, 7], 100), grid("順手", [8], 242)];

  it("closes the gap in the source tier and opens one in the target", () => {
    const orders = previewOrders(grids, 2, { tier: "愛角", index: 1 });
    expect(orders.get("本命")).toEqual([1, 3]);
    expect(orders.get("愛角")).toEqual([4, 2, 5, 6, 7]);
    expect(orders.get("順手")).toEqual([8]);
    const shifts = cellShifts(grids, orders, 2);
    expect(shifts.get(3)).toEqual({ dx: -106, dy: 0 });
    expect(shifts.has(1)).toBe(false);
    expect(shifts.has(4)).toBe(false);
    expect(shifts.get(5)).toEqual({ dx: 106, dy: 0 });
    // 7 wraps from the second row's first cell to its second cell; 6 wraps down a row.
    expect(shifts.get(6)).toEqual({ dx: -212, dy: 42 });
    expect(shifts.get(7)).toEqual({ dx: 106, dy: 0 });
    expect(beforeIdFor(orders, { tier: "愛角", index: 1 }, 2)).toBe(5);
  });

  it("moves the rows below when a tier gains or loses a row", () => {
    // 愛角 grows from 2 rows to 2 (5 cells), 本命 stays 1 row: nothing moves.
    expect(tierOffsets(grids, previewOrders(grids, 2, { tier: "愛角", index: 0 }))).toEqual([0, 0, 0]);
    // 本命 gets a 4th cell (one more row) while 愛角 drops to 3 (one row fewer).
    expect(tierOffsets(grids, previewOrders(grids, 4, { tier: "本命", index: 3 }))).toEqual([0, 42, 0]);
    // 順手 loses its only cell but keeps one row of height.
    expect(tierOffsets(grids, previewOrders(grids, 8, { tier: "本命", index: 0 }))).toEqual([0, 42, 42]);
    const seven = [grid("本命", [1, 2, 3, 4]), grid("愛角", [5], 142)];
    // 本命 drops from 2 rows to 1 when its 4th cell leaves: 愛角 comes up.
    expect(tierOffsets(seven, previewOrders(seven, 4, { tier: "愛角", index: 1 }))).toEqual([0, -42]);
  });

  it("moves within one tier and reports the drop as in front of the next champion", () => {
    const orders = previewOrders(grids, 4, { tier: "愛角", index: 2 });
    expect(orders.get("愛角")).toEqual([5, 6, 4, 7]);
    const shifts = cellShifts(grids, orders, 4);
    expect(shifts.get(5)).toEqual({ dx: -106, dy: 0 });
    expect(shifts.get(6)).toEqual({ dx: -106, dy: 0 });
    expect(shifts.has(7)).toBe(false);
    expect(beforeIdFor(orders, { tier: "愛角", index: 2 }, 4)).toBe(7);
    expect(beforeIdFor(previewOrders(grids, 4, { tier: "順手", index: 1 }), { tier: "順手", index: 1 }, 4)).toBeNull();
  });

  it("leaves everything in place without a target, and skips folded tiers", () => {
    const orders = previewOrders(grids, 2, null);
    expect(cellShifts(grids, orders, 2).size).toBe(0);
    expect(tierOffsets(grids, orders)).toEqual([0, 0, 0]);
    const folded = [grid("本命", [1, 2, 3]), grid("未分類", [9, 10], 100, { collapsed: true })];
    const into = previewOrders(folded, 1, { tier: "未分類", index: 2 });
    expect([...cellShifts(folded, into, 1).keys()]).toEqual([2, 3]);
    expect(tierOffsets(folded, into)).toEqual([0, 0]);
  });
});

describe("tier under the pointer", () => {
  const grids = [grid("本命", [1, 2, 3]), grid("愛角", [4], 100)];
  // 本命 spans y 0..62, 愛角 100..162; the gap between them belongs to neither.
  it("finds the tier row, keeps the previous one near its edge and in gaps", () => {
    expect(pickTier(grids, [0, 0], 300, 30, null)).toBe("本命");
    expect(pickTier(grids, [0, 0], 300, 120, null)).toBe("愛角");
    expect(pickTier(grids, [0, 0], 300, 66, "本命")).toBe("本命");
    expect(pickTier(grids, [0, 0], 300, 80, "愛角")).toBe("愛角");
    expect(pickTier(grids, [0, 0], 300, 80, null)).toBeNull();
  });

  it("uses where the rows are drawn now and drops the target off the board", () => {
    expect(pickTier(grids, [0, 42], 300, 120, null)).toBeNull();
    expect(pickTier(grids, [0, 42], 300, 150, null)).toBe("愛角");
    expect(pickTier(grids, [0, 0], 600, 30, "本命")).toBeNull();
  });
});

describe("moveChampion", () => {
  const roster = (): TierChampion[] => [
    { id: 1, n: "a", t: "本命", f: "" },
    { id: 2, n: "b", t: "本命", f: "" },
    { id: 3, n: "c", t: "愛角", f: "" },
    { id: 4, n: "d", t: "愛角", f: "" },
  ];
  const order = (list: TierChampion[]) => list.map((c) => `${c.id}${c.t}`).join(" ");

  it("moves within a tier", () => {
    const list = roster();
    expect(moveChampion(list, 2, "本命", 1)).toBe(true);
    expect(order(list)).toBe("2本命 1本命 3愛角 4愛角");
  });

  it("moves to another tier in front of a chip", () => {
    const list = roster();
    expect(moveChampion(list, 1, "愛角", 4)).toBe(true);
    expect(order(list)).toBe("2本命 3愛角 1愛角 4愛角");
  });

  it("appends after the tier's last member", () => {
    const list = roster();
    expect(moveChampion(list, 1, "愛角", null)).toBe(true);
    expect(order(list)).toBe("2本命 3愛角 4愛角 1愛角");
  });

  it("appends to the end of the list for an empty tier", () => {
    const list = roster();
    expect(moveChampion(list, 3, "封印", null)).toBe(true);
    expect(order(list)).toBe("1本命 2本命 4愛角 3封印");
  });

  it("puts a champion dropped into an empty tier where that tier belongs, not after 未分類", () => {
    const list = [...roster(), { id: 5, n: "e", t: "未分類", f: "" }];
    expect(moveChampion(list, 1, "順手", null)).toBe(true);
    expect(order(list)).toBe("2本命 3愛角 4愛角 1順手 5未分類");
  });

  it("reports a drop back into the same place as no change", () => {
    const list = roster();
    expect(moveChampion(list, 1, "本命", 2)).toBe(false);
    expect(moveChampion(list, 2, "本命", null)).toBe(false);
    expect(moveChampion(list, 2, "本命", 2)).toBe(false);
    expect(order(list)).toBe("1本命 2本命 3愛角 4愛角");
  });

  it("keeps the same array, so every holder of the roster sees the move", () => {
    const list = roster();
    const same = list;
    moveChampion(list, 4, "本命", 1);
    expect(same).toBe(list);
    expect(order(same)).toBe("4本命 1本命 2本命 3愛角");
  });
});

describe("edgeScrollSpeed", () => {
  it("is zero away from the edges", () => {
    expect(edgeScrollSpeed(300, 0, 600)).toBe(0);
  });

  it("scrolls up near the top and down near the bottom, faster closer to the edge", () => {
    expect(edgeScrollSpeed(40, 0, 600)).toBeLessThan(0);
    expect(edgeScrollSpeed(5, 0, 600)).toBeLessThan(edgeScrollSpeed(40, 0, 600));
    expect(edgeScrollSpeed(560, 0, 600)).toBeGreaterThan(0);
    expect(edgeScrollSpeed(595, 0, 600)).toBeGreaterThan(edgeScrollSpeed(560, 0, 600));
  });

  it("caps the speed past the edge", () => {
    expect(edgeScrollSpeed(-100, 0, 600)).toBe(-18);
    expect(edgeScrollSpeed(900, 0, 600)).toBe(18);
  });
});
