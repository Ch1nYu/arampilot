// Undo / redo stacks for ranking edits. Pure: no DOM, no Tauri.
//
// The undo unit is a whole snapshot of the working ranking plus the active
// save id (`RankingSnapshot`), so one entry can take back a drag, a flag, a
// flash classification, a save switch or a version restore alike. Undo hands
// back the snapshot to apply and remembers the current one for redo.

import type { RankingSaveItem } from "./rankingSaves";

export interface RankingSnapshot {
  /** Active ranking save at that moment. */
  activeId: string;
  /** Working ranking in list order, weights (elo / matches) included. */
  items: RankingSaveItem[];
}

export interface UndoEntry<T> {
  /** What the edit did, shown in the toast ("已把娜米移到本命"). */
  label: string;
  /** State to go back to. */
  snapshot: T;
  /** Champion the edit was about; the flash card goes back to it on undo. */
  focusId?: number;
}

export const UNDO_LIMIT = 50;

export class UndoHistory<T> {
  private undoStack: UndoEntry<T>[] = [];
  private redoStack: UndoEntry<T>[] = [];

  constructor(private readonly limit = UNDO_LIMIT) {}

  /** Remember the state before an edit; a new edit clears the redo stack. */
  record(entry: UndoEntry<T>) {
    this.undoStack.push(entry);
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack = [];
  }

  /** Step back: returns the entry whose snapshot to apply; `current` becomes redoable. */
  undo(current: T): UndoEntry<T> | null {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    this.redoStack.push({ ...entry, snapshot: current });
    return entry;
  }

  /** Step forward again: returns the entry whose snapshot to apply; `current` becomes undoable. */
  redo(current: T): UndoEntry<T> | null {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.undoStack.push({ ...entry, snapshot: current });
    return entry;
  }

  clear() {
    this.undoStack = [];
    this.redoStack = [];
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Label of the edit the next undo takes back. */
  get lastLabel(): string | null {
    return this.undoStack[this.undoStack.length - 1]?.label ?? null;
  }
}

/** Same ranking: order, tier, flag and weights per champion (names are not part of it). */
export function sameItems(a: RankingSaveItem[], b: RankingSaveItem[]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i];
      return x.id === y.id && x.tier === y.tier && x.flag === y.flag && x.elo === y.elo && x.matches === y.matches;
    })
  );
}

export function sameSnapshot(a: RankingSnapshot, b: RankingSnapshot): boolean {
  return a.activeId === b.activeId && sameItems(a.items, b.items);
}

/** True when a keyboard shortcut belongs to the focused text field, not to the app. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).tagName !== "string") return false;
  const el = target as HTMLElement;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable === true;
}

/** Ctrl+Z → undo, Ctrl+Shift+Z / Ctrl+Y → redo, anything else → null. */
export function undoShortcut(e: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): "undo" | "redo" | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  const key = e.key.toLowerCase();
  if (key === "z") return e.shiftKey ? "redo" : "undo";
  if (key === "y" && !e.shiftKey) return "redo";
  return null;
}
