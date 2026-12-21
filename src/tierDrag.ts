// Pure parts of the tier-board drag: the grid measured at drag start, where a drop lands, how the other
// cells make way, how the roster changes, how fast the edge scrolls.

import { findTierInsertIndex } from "./tiers";
import type { TierChampion } from "./types";

/**
 * One tier's cell grid, measured once when a drag starts, in scroll-content
 * coordinates so wheel or edge scrolling during the drag never invalidates it.
 */
export interface TierGrid {
  tier: string;
  /** Top-left corner of the first cell. */
  x0: number;
  y0: number;
  cols: number;
  cellW: number;
  cellH: number;
  gapX: number;
  gapY: number;
  /** The whole tier row (label column included), used to tell which tier the pointer is over. */
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** Ids in display order at drag start; the dragged one included when it starts here. */
  ids: number[];
  /** Folded tier (未分類): no visible cells, a drop goes to its end. */
  collapsed: boolean;
}

export interface DropTarget {
  tier: string;
  /** Position among the tier's other champions (the dragged one left out). */
  index: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Rows a tier takes for `n` cells; an empty tier still keeps one row of height. */
export function rowsFor(n: number, cols: number): number {
  return Math.max(1, Math.ceil(n / Math.max(1, cols)));
}

/** Top-left of cell `index` in a grid. */
export function cellPos(g: TierGrid, index: number): { x: number; y: number } {
  const cols = Math.max(1, g.cols);
  return {
    x: g.x0 + (index % cols) * (g.cellW + g.gapX),
    y: g.y0 + Math.floor(index / cols) * (g.cellH + g.gapY),
  };
}

/**
 * Slot along one axis for a card at fractional slot position `f`, starting
 * from slot `s0`: it moves one slot over only once its leading edge passes the
 * middle of the next cell (`a` = that distance in slots), so a small wobble of
 * the hand never shuffles the neighbours.
 */
function stepSlot(f: number, s0: number, a: number): number {
  const d = f - s0;
  if (d >= a) return s0 + 1 + Math.floor(d - a);
  if (d <= -a) return s0 - 1 - Math.floor(-d - a);
  return s0;
}

/**
 * Insertion index (among the `n` other cells) for the dragged card whose
 * top-left is at (cx, cy) in the grid's frame. From the slot it holds now
 * (`prev`), the card takes a neighbour's slot only when one of its edges goes
 * past the middle of that neighbour, whatever part of the card the pointer
 * holds. Entering the tier (`prev` null) takes the slot nearest the card. The
 * pointer (px, py) over the tier label, below the last row or on a folded tier
 * means the end of the tier.
 */
export function cardInsertIndex(
  g: TierGrid, n: number, px: number, py: number, cx: number, cy: number, prev: number | null,
): number {
  if (g.collapsed || px < g.x0 - g.gapX) return n;
  const cols = Math.max(1, g.cols);
  const pitchX = g.cellW + g.gapX;
  const pitchY = g.cellH + g.gapY;
  // Below the last row (the tier's bottom padding) means the end of the tier.
  if (py > g.y0 + rowsFor(n, cols) * pitchY - g.gapY / 2) return n;
  const fc = (cx - g.x0) / pitchX;
  const fr = (cy - g.y0) / pitchY;
  let row: number;
  let col: number;
  if (prev === null || prev > n) {
    row = Math.round(fr);
    col = Math.round(fc);
  } else {
    row = stepSlot(fr, Math.floor(prev / cols), (g.gapY + g.cellH / 2) / pitchY);
    col = stepSlot(fc, prev % cols, (g.gapX + g.cellW / 2) / pitchX);
  }
  row = clamp(row, 0, rowsFor(n + 1, cols) - 1);
  col = clamp(col, 0, cols - 1);
  return clamp(row * cols + col, 0, n);
}

/**
 * Tier under the pointer, using each tier row where it is drawn now (`offsets`
 * are the rows' current shifts). The previous tier sticks within `margin` px
 * of its edge; a pointer in a gap between rows keeps the previous tier; a
 * pointer off the board to the left or right means no target.
 */
export function pickTier(grids: TierGrid[], offsets: number[], x: number, y: number, prev: string | null, margin = 8): string | null {
  const board = grids[0];
  if (!board || x < board.left - margin || x > board.right + margin) return null;
  const at = grids.findIndex((g) => g.tier === prev);
  if (at >= 0 && y >= grids[at].top + offsets[at] - margin && y <= grids[at].bottom + offsets[at] + margin) return prev;
  const hit = grids.findIndex((g, i) => y >= g.top + offsets[i] && y <= g.bottom + offsets[i]);
  return hit >= 0 ? grids[hit].tier : prev;
}

/** Each tier's ids after dropping `dragId` at `target` (or as they were, with no target). */
export function previewOrders(grids: TierGrid[], dragId: number, target: DropTarget | null): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const g of grids) {
    if (!target) {
      out.set(g.tier, g.ids);
      continue;
    }
    const ids = g.ids.filter((id) => id !== dragId);
    if (g.tier === target.tier) ids.splice(clamp(target.index, 0, ids.length), 0, dragId);
    out.set(g.tier, ids);
  }
  return out;
}

/**
 * Vertical shift (px) of every tier row so a tier that gains a row pushes the
 * rows below down and a tier that loses one lets them come up.
 */
export function tierOffsets(grids: TierGrid[], orders: Map<string, number[]>): number[] {
  const offsets: number[] = [];
  let acc = 0;
  for (const g of grids) {
    offsets.push(acc);
    if (g.collapsed) continue;
    const before = rowsFor(g.ids.length, g.cols);
    const after = rowsFor(orders.get(g.tier)?.length ?? g.ids.length, g.cols);
    acc += (after - before) * (g.cellH + g.gapY);
  }
  return offsets;
}

/**
 * Translation of every visible cell (the dragged one excepted) from its slot at
 * drag start to its slot in the preview, inside its own tier row. Cells that
 * stay put are left out.
 */
export function cellShifts(grids: TierGrid[], orders: Map<string, number[]>, dragId: number): Map<number, { dx: number; dy: number }> {
  const out = new Map<number, { dx: number; dy: number }>();
  for (const g of grids) {
    if (g.collapsed) continue;
    const next = orders.get(g.tier) ?? g.ids;
    g.ids.forEach((id, from) => {
      if (id === dragId) return;
      const to = next.indexOf(id);
      if (to < 0 || to === from) return;
      const a = cellPos(g, from);
      const b = cellPos(g, to);
      out.set(id, { dx: b.x - a.x, dy: b.y - a.y });
    });
  }
  return out;
}

/** The champion the dropped one lands in front of (null = end of the tier). */
export function beforeIdFor(orders: Map<string, number[]>, target: DropTarget, dragId: number): number | null {
  const ids = orders.get(target.tier) ?? [];
  const at = ids.indexOf(dragId);
  return at >= 0 ? ids[at + 1] ?? null : null;
}

/**
 * Move champion `id` into `tier`, in front of `beforeId` (null = after the tier's last member, or where an
 * empty tier belongs in the tier order). Returns false,
 * with `list` left as it was, when the drop would not change the order or the tier.
 */
export function moveChampion(list: TierChampion[], id: number, tier: string, beforeId: number | null): boolean {
  const from = list.findIndex((c) => c.id === id);
  if (from < 0 || beforeId === id) return false;
  const item = list[from];
  const rest = list.filter((c) => c !== item);
  let at: number;
  if (beforeId != null) {
    at = rest.findIndex((c) => c.id === beforeId);
    if (at < 0) return false;
  } else {
    at = findTierInsertIndex(rest, tier);
  }
  if (at === from && item.t === tier) return false;
  item.t = tier;
  rest.splice(at, 0, item);
  list.splice(0, list.length, ...rest);
  return true;
}

/** Auto-scroll step (px per frame) for a pointer at `y` near the top or bottom edge of a scroller. */
export function edgeScrollSpeed(y: number, top: number, bottom: number, edge = 48, max = 18): number {
  if (y < top + edge) return -Math.ceil(max * Math.min(1, (top + edge - y) / edge));
  if (y > bottom - edge) return Math.ceil(max * Math.min(1, (y - (bottom - edge)) / edge));
  return 0;
}
