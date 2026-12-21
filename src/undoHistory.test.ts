import { describe, expect, it } from "vitest";
import { isEditableTarget, sameItems, sameSnapshot, undoShortcut, UndoHistory, type RankingSnapshot } from "./undoHistory";

const snap = (activeId: string, ...tiers: string[]): RankingSnapshot => ({
  activeId,
  items: tiers.map((tier, i) => ({ id: i + 1, name: `c${i + 1}`, tier, flag: "" })),
});

describe("undo history", () => {
  it("undoes back to the recorded state and redoes forward again", () => {
    const h = new UndoHistory<RankingSnapshot>();
    const s0 = snap("a", "本命", "愛角");
    const s1 = snap("a", "愛角", "愛角");
    h.record({ label: "已把 c1 移到愛角", snapshot: s0, focusId: 1 });
    expect(h.canUndo).toBe(true);
    expect(h.lastLabel).toBe("已把 c1 移到愛角");

    const back = h.undo(s1);
    expect(back?.snapshot).toBe(s0);
    expect(back?.focusId).toBe(1);
    expect(h.canUndo).toBe(false);
    expect(h.canRedo).toBe(true);

    const forward = h.redo(s0);
    expect(forward?.snapshot).toBe(s1);
    expect(h.canRedo).toBe(false);
    expect(h.undo(s1)?.snapshot).toBe(s0);
  });

  it("treats a save switch like any other edit: the active save id is part of the unit", () => {
    const h = new UndoHistory<RankingSnapshot>();
    const onA = snap("a", "本命");
    const onB = snap("b", "封印");
    h.record({ label: "已切換到「B」", snapshot: onA });
    const back = h.undo(onB);
    expect(back?.snapshot.activeId).toBe("a");
    expect(h.redo(onA)?.snapshot.activeId).toBe("b");
  });

  it("drops the redo stack on a new edit and caps the undo stack", () => {
    const h = new UndoHistory<number>(3);
    h.record({ label: "1", snapshot: 1 });
    h.record({ label: "2", snapshot: 2 });
    h.undo(3);
    expect(h.canRedo).toBe(true);
    h.record({ label: "x", snapshot: 9 });
    expect(h.canRedo).toBe(false);
    for (let i = 0; i < 5; i++) h.record({ label: String(i), snapshot: i });
    const seen: number[] = [];
    let e;
    while ((e = h.undo(-1))) seen.push(e.snapshot);
    expect(seen).toEqual([4, 3, 2]);
    expect(h.undo(-1)).toBeNull();
    h.clear();
    expect(h.canRedo).toBe(false);
  });

  it("compares rankings by order, tier, flag and weights, not names", () => {
    const a = snap("a", "本命", "愛角");
    const renamed = { ...a, items: a.items.map((i) => ({ ...i, name: "x" })) };
    expect(sameSnapshot(a, renamed)).toBe(true);
    expect(sameSnapshot(a, { ...a, activeId: "b" })).toBe(false);
    expect(sameItems(a.items, [...a.items].reverse())).toBe(false);
    expect(sameItems(a.items, a.items.map((i) => (i.id === 1 ? { ...i, elo: 1500 } : i)))).toBe(false);
    expect(sameItems(a.items, a.items.map((i) => (i.id === 2 ? { ...i, flag: "lock" } : i)))).toBe(false);
  });
});

describe("undo shortcuts", () => {
  const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({
    key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods,
  });

  it("maps Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y", () => {
    expect(undoShortcut(key("z", { ctrlKey: true }))).toBe("undo");
    expect(undoShortcut(key("Z", { ctrlKey: true, shiftKey: true }))).toBe("redo");
    expect(undoShortcut(key("y", { ctrlKey: true }))).toBe("redo");
    expect(undoShortcut(key("z"))).toBeNull();
    expect(undoShortcut(key("z", { ctrlKey: true, altKey: true }))).toBeNull();
  });

  it("leaves text fields to the browser", () => {
    expect(isEditableTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: false } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});
