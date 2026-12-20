import { describe, expect, it } from "vitest";
import { dropSlot, edgeScrollSpeed, moveChampion, type ChipBox } from "./tierDrag";
import type { TierChampion } from "./types";

/** Two rows of chips 100px wide, 36px high, 6px apart: ids 1 2 3 / 4 5. */
const box = (id: number, col: number, row: number): ChipBox => ({
  id,
  left: col * 106,
  top: row * 42,
  right: col * 106 + 100,
  bottom: row * 42 + 36,
});
const rows = [box(1, 0, 0), box(2, 1, 0), box(3, 2, 0), box(4, 0, 1), box(5, 1, 1)];

describe("dropSlot", () => {
  it("goes in front of the chip whose left half is under the pointer", () => {
    expect(dropSlot(rows, 120, 18, 6, 0, 0)).toEqual({ beforeId: 2, markX: 103, markTop: 0 });
  });

  it("goes after a chip when the pointer is on its right half", () => {
    expect(dropSlot(rows, 80, 18, 6, 0, 0)).toEqual({ beforeId: 2, markX: 103, markTop: 0 });
  });

  it("goes after the last chip of a row, with the bar drawn on that row", () => {
    expect(dropSlot(rows, 400, 18, 6, 0, 0)).toEqual({ beforeId: 4, markX: 315, markTop: 0 });
  });

  it("goes to the end of the tier below or right of the last chip", () => {
    expect(dropSlot(rows, 300, 60, 6, 0, 0)).toEqual({ beforeId: null, markX: 209, markTop: 42 });
    expect(dropSlot(rows, 10, 200, 6, 0, 0)).toEqual({ beforeId: null, markX: 209, markTop: 42 });
  });

  it("goes in front of the first chip from the padding above it", () => {
    expect(dropSlot(rows, 300, -20, 6, 0, 0)).toEqual({ beforeId: 1, markX: -3, markTop: 0 });
  });

  it("uses the given origin in an empty tier", () => {
    expect(dropSlot([], 50, 50, 6, 12, 34)).toEqual({ beforeId: null, markX: 12, markTop: 34 });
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
