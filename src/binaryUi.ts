// 整理排序 → 排順序: binary insertion inside one tier (src/binarySort.ts).
//
// An answer that only narrows the range stays in the session (⌫ takes it
// back). An answer that locks a champion somewhere new reorders the tier
// through rankingStore, so it is one undo step like any other edit. Sessions
// are cached by the tier order they produce: when undo brings an old order
// back, the comparison that led away from it comes back too.

import {
  applyTierOrder,
  chooseBinary,
  createBinarySession,
  isDone,
  orderedIds,
  pivotIndex,
  resumeSortedCount,
  stepsLeft,
  type BinaryAction,
  type BinarySession,
} from "./binarySort";
import { escapeHtml, img, thumb } from "./html";
import { canUndoRanking, editRanking, undoRanking } from "./rankingStore";
import { state } from "./state";
import { TIER_CLASS } from "./tiers";

/** Tiers this tab orders; 封印 and 未分類 are never sorted here. */
const ORDER_TIERS = ["本命", "愛角", "順手", "勉強"] as const;
type OrderTier = (typeof ORDER_TIERS)[number];

const PROGRESS_KEY = "arampilot.binarySort.v1";
const CACHE_LIMIT = 200;

interface Slot {
  session: BinarySession;
  /** Answers since the last reorder that only narrowed the range. */
  steps: BinarySession[];
}

let currentTier: OrderTier = "本命";
const cache = new Map<string, Slot>();

function tierIds(tier: string): number[] {
  return state.profileList.filter((c) => c.t === tier).map((c) => c.id);
}

const orderKey = (tier: string, ids: number[]) => `${tier}:${ids.join(",")}`;

function sameOrder(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/** Stored progress, keyed by tier; garbage (or disabled storage) reads as empty. */
function readStoredProgress(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PROGRESS_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Remember the tier's order and lock count so the next launch resumes where it stopped. */
function storeProgress(tier: string, session: BinarySession) {
  try {
    const all = readStoredProgress();
    all[tier] = { ids: orderedIds(session), sortedCount: session.sorted.length };
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(all));
  } catch {
    // Storage disabled or full: progress lives in memory for this run.
  }
}

function remember(key: string, slot: Slot) {
  cache.delete(key);
  cache.set(key, slot);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
}

/** The session for the tier as it is drawn now: cached, resumed from storage, or new. */
function slotFor(tier: OrderTier): Slot {
  const ids = tierIds(tier);
  const key = orderKey(tier, ids);
  let slot = cache.get(key);
  if (!slot) {
    slot = { session: createBinarySession(tier, ids, resumeSortedCount(readStoredProgress()[tier], ids)), steps: [] };
    remember(key, slot);
  }
  return slot;
}

/** Answer the current comparison. */
export function binaryAct(action: BinaryAction) {
  const tier = currentTier;
  if (tierIds(tier).length < 2) return;
  const slot = slotFor(tier);
  const old = slot.session;
  if (isDone(old)) return;
  const next = chooseBinary(old, action);
  const before = orderedIds(old);
  const after = orderedIds(next);
  hitFighter(action);
  storeProgress(tier, next);
  if (sameOrder(before, after)) {
    slot.steps.push(old);
    slot.session = next;
    renderOrder(true);
    return;
  }
  // The slot for the old order keeps `old`, so undoing this reorder lands on the same question.
  remember(orderKey(tier, after), { session: next, steps: [] });
  swapNext = true;
  editRanking(`${tier}順位已更新`, () => applyTierOrder(state.profileList, tier, after), { quiet: true });
}

/** ⌫: take back the last answer; past the last reorder, that is the last ranking edit. */
export function undoBinary() {
  const slot = tierIds(currentTier).length >= 2 ? slotFor(currentTier) : null;
  const prev = slot?.steps.pop();
  if (slot && prev) {
    slot.session = prev;
    storeProgress(currentTier, prev);
    renderOrder(true);
    return;
  }
  swapNext = true;
  undoRanking();
}

/** Start this tier over from its current order; the list changes with the next answer. */
function restartTier() {
  const ids = tierIds(currentTier);
  if (ids.length < 2) return;
  const session = createBinarySession(currentTier, ids, 1);
  remember(orderKey(currentTier, ids), { session, steps: [] });
  storeProgress(currentTier, session);
  renderOrder(true);
}

/** The pair being asked about in the current tier, or null when there is none. */
export function binaryQuestion(): { challenger: number; pivot: number } | null {
  if (tierIds(currentTier).length < 2) return null;
  const s = slotFor(currentTier).session;
  return s.current === null ? null : { challenger: s.current, pivot: s.sorted[pivotIndex(s)] };
}

/* ---------- Render ---------- */

let swapNext = false;

function hitFighter(action: BinaryAction) {
  const pick = action === "challenger" ? "challenger" : action === "pivot" ? "pivot" : null;
  if (!pick) return;
  const el = document.querySelector<HTMLElement>(`#binVs [data-pick="${pick}"]`);
  el?.classList.add("hit");
}

function fighterHtml(id: number, pick: "challenger" | "pivot"): string {
  const c = state.profileList.find((x) => x.id === id);
  if (!c) return "";
  const key = pick === "challenger" ? "←" : "→";
  return `<button type="button" class="fighter${pick === "pivot" ? " anchor" : ""}" data-pick="${pick}">${img(c.id, c.n)}<b>${escapeHtml(c.n)}</b><span class="k">${key}</span></button>`;
}

function listRow(id: number, cls: string): string {
  const c = state.profileList.find((x) => x.id === id);
  if (!c) return "";
  return `<li${cls ? ` class="${cls}"` : ""}>${thumb(c.id, c.n)}<span>${escapeHtml(c.n)}</span></li>`;
}

function setDisabled(id: string, disabled: boolean) {
  const el = document.getElementById(id) as HTMLButtonElement | null;
  if (el) el.disabled = disabled;
}

export function renderOrder(swap = false) {
  const seg = document.getElementById("ordTier");
  if (seg) {
    seg.innerHTML = ORDER_TIERS.map(
      (t) =>
        `<button type="button" class="${t === currentTier ? "on" : ""}" data-tier="${t}"><i class="tdot ${TIER_CLASS[t]}"></i>${t}<span class="n">${tierIds(t).length}</span></button>`
    ).join("");
  }
  const ids = tierIds(currentTier);
  const slot = ids.length >= 2 ? slotFor(currentTier) : null;
  const active = slot && !isDone(slot.session) ? slot.session : null;

  const status = document.getElementById("ordStatus");
  if (status) {
    status.textContent = active
      ? `哪隻比較想玩？還有 ${active.queue.length + 1} 隻要排，這隻最多再 ${stepsLeft(active)} 下`
      : ids.length < 2
        ? ""
        : `${currentTier}排好了，可以拖曳微調，或按「重排這層」從頭來`;
  }
  const vs = document.getElementById("binVs");
  if (vs) {
    if (active && active.current !== null) {
      const pivot = active.sorted[pivotIndex(active)];
      vs.innerHTML = fighterHtml(active.current, "challenger") + `<span class="mid">比</span>` + fighterHtml(pivot, "pivot");
    } else {
      vs.innerHTML = `<div class="vs-empty">${ids.length < 2 ? "這一層不到兩隻" : "這一層排好了"}</div>`;
    }
    if (swap || swapNext) {
      vs.classList.remove("swap");
      void vs.offsetWidth;
      vs.classList.add("swap");
    }
  }
  swapNext = false;

  const list = document.getElementById("ordList");
  if (list) {
    const s = slot?.session;
    list.innerHTML = s
      ? s.sorted.map((id) => listRow(id, "")).join("") +
        (s.current !== null ? listRow(s.current, "cur") : "") +
        s.queue.map((id) => listRow(id, "pending")).join("")
      : ids.map((id) => listRow(id, "")).join("");
  }

  for (const id of ["binTie", "binTop", "binBottom"]) setDisabled(id, !active);
  setDisabled("binUndo", !(slot?.steps.length || canUndoRanking()));
  setDisabled("binRestart", ids.length < 2);
}

/** Keys of the 排順序 tab; true when the key was used. */
export function orderKeyDown(e: KeyboardEvent): boolean {
  const keys: Record<string, BinaryAction> = {
    ArrowLeft: "challenger",
    ArrowRight: "pivot",
    ArrowUp: "tie",
    " ": "top",
    ArrowDown: "bottom",
  };
  if (keys[e.key]) {
    binaryAct(keys[e.key]);
    return true;
  }
  if (e.key === "Backspace") {
    undoBinary();
    return true;
  }
  return false;
}

export function initBinaryUi() {
  document.getElementById("ordTier")?.addEventListener("click", (e) => {
    const tier = (e.target as HTMLElement).closest<HTMLElement>("[data-tier]")?.dataset.tier as OrderTier | undefined;
    if (!tier || tier === currentTier) return;
    currentTier = tier;
    renderOrder(true);
  });
  document.getElementById("binVs")?.addEventListener("click", (e) => {
    const pick = (e.target as HTMLElement).closest<HTMLElement>("[data-pick]")?.dataset.pick;
    if (pick === "challenger" || pick === "pivot") binaryAct(pick);
  });
  const onClick = (id: string, fn: () => void) => document.getElementById(id)?.addEventListener("click", fn);
  onClick("binTie", () => binaryAct("tie"));
  onClick("binTop", () => binaryAct("top"));
  onClick("binBottom", () => binaryAct("bottom"));
  onClick("binUndo", undoBinary);
  onClick("binRestart", restartTier);
}

/** Jump to a tier (the classify tab's 接著排順序 picks the first one with two or more). */
export function focusOrderTier() {
  const first = ORDER_TIERS.find((t) => tierIds(t).length >= 2);
  if (first && tierIds(currentTier).length < 2) currentTier = first;
}
