// Pure parts of the tier-board drag: where a drop lands, how the roster changes, how fast the edge scrolls.

import type { TierChampion } from "./types";

/** A chip's box in viewport pixels, in board (reading) order. */
export interface ChipBox {
  id: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Where a drop lands: in front of `beforeId` (null = end of the tier), and where to draw the insertion bar. */
export interface DropSlot {
  beforeId: number | null;
  markX: number;
  markTop: number;
}

/**
 * Insertion point for pointer (x, y) among one tier's chips (the dragged chip already left out). Chips sit in
 * rows; a pointer inside a row goes in front of the first chip whose centre is to its right, a pointer past
 * the row's last chip goes after it, and a pointer below every row goes to the end of the tier.
 */
export function dropSlot(chips: ChipBox[], x: number, y: number, gap: number, emptyX: number, emptyTop: number): DropSlot {
  const half = gap / 2;
  let rowEnd: ChipBox | null = null;
  for (const c of chips) {
    const inRow = y >= c.top - half && y <= c.bottom + half;
    if (inRow && x < (c.left + c.right) / 2) return { beforeId: c.id, markX: c.left - half, markTop: c.top };
    if (!inRow && y < c.top - half) {
      return rowEnd
        ? { beforeId: c.id, markX: rowEnd.right + half, markTop: rowEnd.top }
        : { beforeId: c.id, markX: c.left - half, markTop: c.top };
    }
    if (inRow) rowEnd = c;
  }
  const last = chips[chips.length - 1];
  return last
    ? { beforeId: null, markX: last.right + half, markTop: last.top }
    : { beforeId: null, markX: emptyX, markTop: emptyTop };
}

/**
 * Move champion `id` into `tier`, in front of `beforeId` (null = after the tier's last member). Returns false,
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
    const last = rest.map((c) => c.t).lastIndexOf(tier);
    at = last >= 0 ? last + 1 : rest.length;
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
