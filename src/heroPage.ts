// 英雄 page: the tier board, its drag, the chip and ⋯ menus, and the switch
// into 整理排序. Every ranking change goes through rankingStore.editRanking.

import { invoke } from "@tauri-apps/api/core";
import { matchesChampion, searchKey } from "./championSearch";
import { escapeHtml, thumb } from "./html";
import { isImeKey } from "./keyboard";
import { addLog } from "./logs";
import { closeMenu, openMenu, toggleMenu, type MenuEntry } from "./menu";
import { editRanking } from "./rankingStore";
import { state } from "./state";
import {
  beforeIdFor,
  cardInsertIndex,
  cellPos,
  cellShifts,
  edgeScrollSpeed,
  moveChampion,
  pickTier,
  previewOrders,
  tierOffsets,
  type DropTarget,
  type TierGrid,
} from "./tierDrag";
import {
  calculateScores,
  FLAG_ICON,
  FLAG_NAME,
  findTierInsertIndex,
  seedTiersFromMastery,
  TIER_CLASS,
  TIER_ORDER,
  tierRangeText,
} from "./tiers";
import type { ChampionMasteryItem, TierChampion } from "./types";

export interface HeroPageDeps {
  /** Open 整理排序 on a tab. */
  openSort: (tab: "classify" | "order") => void;
  /** Short message at the bottom of the window. */
  toast: (text: string) => void;
}
let deps: HeroPageDeps;

const UNRANKED = "未分類";
const FLAG_KEYS = ["lock", "give", "nograb"];
/** 未分類 starts folded; search opens it while there is a query. */
let unrankedOpen = false;
/** Set while 整理排序 covers the board; the board renders once it shows again. */
let boardHidden = false;
let boardStale = false;

/* ---------- Board ---------- */

function flagBadge(flag: string): string {
  const name = FLAG_NAME[flag];
  return name ? `<svg class="fl ${flag}" aria-hidden="true"><use href="#${FLAG_ICON[flag]}"/></svg>` : "";
}

export function chipHtml(c: TierChampion, score: number | null | undefined): string {
  const flag = FLAG_NAME[c.f];
  const label = `${c.n}${flag ? `（${flag}）` : ""}`;
  return `<div class="chip" tabindex="0" data-id="${c.id}" title="${escapeHtml(label)} · 右鍵設定標記" aria-label="${escapeHtml(label)}"><span class="av">${thumb(c.id, c.n)}${flagBadge(c.f)}</span><span class="nm">${escapeHtml(c.n)}</span><span class="sc">${score ?? ""}</span></div>`;
}

function dotHtml(tier: string): string {
  const cls = TIER_CLASS[tier];
  return `<i class="tdot${cls ? ` ${cls}` : ""}"></i>`;
}

function tierHtml(tier: string, members: TierChampion[], scores: Record<number, number | null>): string {
  const n = `<span class="n">${members.length}</span>`;
  const head =
    tier === UNRANKED
      ? `<button type="button" class="tier-fold" aria-expanded="${unrankedOpen}"><svg><use href="#i-chev"/></svg><span class="tn">${tier}</span>${n}</button>`
      : `${dotHtml(tier)}<span class="tn">${tier}</span>${n}`;
  const range = tierRangeText(tier);
  return `<section class="tier${tier === UNRANKED ? " unr" : ""}" data-t="${tier}"><div class="tier-h"${range ? ` title="${range}"` : ""}>${head}</div><div class="chips" data-t="${tier}">${members.map((c) => chipHtml(c, scores[c.id])).join("")}</div></section>`;
}

const EMPTY_HTML = `<div class="board-empty" id="boardEmpty" hidden><b>還沒有排序</b><div class="btns"><button type="button" class="btn primary" data-act="seed">依帳號專精初排</button><button type="button" class="btn" data-act="sort">自己分</button></div></div>`;

function isUnsorted(): boolean {
  return state.profileList.length > 0 && state.profileList.every((c) => c.t === UNRANKED);
}

export function renderTiers() {
  cancelDrag();
  if (boardHidden) {
    boardStale = true;
    return;
  }
  boardStale = false;
  const board = document.getElementById("tiers");
  if (!board) return;
  const list = state.profileList;
  const scores = calculateScores(list);
  const byTier = new Map<string, TierChampion[]>(TIER_ORDER.map((t) => [t, []]));
  for (const c of list) (byTier.get(c.t) ?? byTier.get(UNRANKED)!).push(c);
  const focused = document.activeElement?.closest?.<HTMLElement>("#tiers .chip, #tiers .tier-fold");
  board.innerHTML = EMPTY_HTML + TIER_ORDER.map((t) => tierHtml(t, byTier.get(t)!, scores)).join("");
  refreshEmptyState();
  applySearch();
  if (focused) {
    // Every chip was replaced: keep the focus on the same champion, or on the 未分類 header that folds it away.
    const chip = board.querySelector<HTMLElement>(`.chip[data-id="${focused.dataset.id}"]`);
    const target = chip && !chip.closest(".folded") ? chip : board.querySelector<HTMLElement>(".tier-fold");
    target?.focus({ preventScroll: true });
  }
}

function refreshEmptyState() {
  const empty = document.getElementById("boardEmpty");
  if (empty) empty.hidden = !isUnsorted();
}

/**
 * After a drop moved one chip in the DOM: refresh the tier counts and every
 * score in place instead of rebuilding the board.
 */
export function refreshBoardNumbers() {
  if (boardHidden) {
    boardStale = true;
    return;
  }
  const board = document.getElementById("tiers");
  if (!board) return;
  const scores = calculateScores(state.profileList);
  board.querySelectorAll<HTMLElement>(".tier").forEach((sec) => {
    const n = sec.querySelector(".tier-h .n");
    const count = String(sec.querySelectorAll(".chip").length);
    if (n && n.textContent !== count) n.textContent = count;
  });
  board.querySelectorAll<HTMLElement>(".chip").forEach((chip) => {
    const sc = chip.querySelector(".sc");
    const text = String(scores[Number(chip.dataset.id)] ?? "");
    if (sc && sc.textContent !== text) sc.textContent = text;
  });
  refreshEmptyState();
}

/* ---------- Search: locate, never filter ---------- */
// Every chip stays where it is, so a drag during a search measures and scores against the whole
// tier. Matches get a ring, the rest step back, and Enter / arrows walk the matches like Ctrl+F.

/** The board row a champion is drawn in (an unknown tier is drawn as 未分類). */
function boardTier(c: TierChampion): string {
  return (TIER_ORDER as readonly string[]).includes(c.t) ? c.t : UNRANKED;
}

/** Every champion of a tier in ranking order: what a drag measures and drops among, whatever the search shows. */
export function dragTierIds(list: TierChampion[], tier: string): number[] {
  return list.filter((c) => boardTier(c) === tier).map((c) => c.id);
}

/** Ids matching the query in board order (tier by tier, as drawn); none for an empty query. */
export function searchHits(list: TierChampion[], query: string): number[] {
  if (!searchKey(query)) return [];
  return TIER_ORDER.flatMap((t) => list.filter((c) => boardTier(c) === t && matchesChampion(query, c.id, c.n)).map((c) => c.id));
}

/** The next (or previous) match, wrapping around; -1 without matches. */
export function stepHit(pos: number, count: number, dir: 1 | -1): number {
  if (count <= 0) return -1;
  return (((pos < 0 ? (dir > 0 ? -1 : 0) : pos) + dir) % count + count) % count;
}

let hitIds: number[] = [];
let hitPos = -1;

function searchQuery(): string {
  return (document.getElementById("search") as HTMLInputElement | null)?.value ?? "";
}

/** Ring the matches. A new query starts at the first match; a redraw keeps the one stepped to. */
function applySearch(newQuery = false) {
  const board = document.getElementById("tiers");
  if (!board) return;
  const q = searchQuery();
  const current = hitIds[hitPos];
  hitIds = searchHits(state.profileList, q);
  const kept = newQuery ? -1 : hitIds.indexOf(current);
  hitPos = kept >= 0 ? kept : hitIds.length ? 0 : -1;
  const hits = new Set(hitIds);
  board.classList.toggle("searching", searchKey(q) !== "");
  board.querySelectorAll<HTMLElement>(".chip").forEach((chip) => {
    chip.classList.toggle("hit", hits.has(Number(chip.dataset.id)));
  });
  markCurrentHit(board);
  // 未分類 opens while it holds a match, and folds back once the search moves on.
  const unrHit = state.profileList.some((c) => boardTier(c) === UNRANKED && hits.has(c.id));
  const open = unrankedOpen || unrHit;
  const unr = board.querySelector<HTMLElement>(".tier.unr");
  unr?.classList.toggle("folded", !open);
  unr?.querySelector(".tier-fold")?.setAttribute("aria-expanded", String(open));
  if (newQuery) revealHit();
}

function markCurrentHit(board: HTMLElement) {
  const id = hitIds[hitPos];
  board.querySelector(".chip.hit-cur")?.classList.remove("hit-cur");
  if (id !== undefined) board.querySelector(`.chip[data-id="${id}"]`)?.classList.add("hit-cur");
  const count = document.getElementById("searchCount");
  if (count) {
    const q = searchKey(searchQuery());
    count.textContent = !q ? "" : hitIds.length ? `${hitPos + 1}/${hitIds.length}` : "沒有";
  }
}

/** Scroll the current match into the middle of the page. */
function revealHit() {
  const id = hitIds[hitPos];
  if (id === undefined) return;
  document.querySelector<HTMLElement>(`#tiers .chip[data-id="${id}"]`)?.scrollIntoView({
    block: "center",
    behavior: reducedMotion() ? "auto" : "smooth",
  });
}

function onSearchKey(e: KeyboardEvent) {
  if (isImeKey(e)) return;
  const input = e.currentTarget as HTMLInputElement;
  if (e.key === "Escape") {
    if (!input.value) return;
    e.preventDefault();
    e.stopPropagation();
    input.value = "";
    applySearch(true);
    return;
  }
  const dir = e.key === "ArrowDown" || (e.key === "Enter" && !e.shiftKey) ? 1 : e.key === "ArrowUp" || e.key === "Enter" ? -1 : 0;
  if (!dir) return;
  e.preventDefault();
  if (!hitIds.length) return;
  hitPos = stepHit(hitPos, hitIds.length, dir);
  const board = document.getElementById("tiers");
  if (board) markCurrentHit(board);
  revealHit();
}

/** Show a chip that an action just touched. */
function pulseChip(id: number) {
  const chip = document.querySelector<HTMLElement>(`#tiers .chip[data-id="${id}"]`);
  if (!chip) return;
  chip.classList.remove("pulse");
  void chip.offsetWidth;
  chip.classList.add("pulse");
}

/* ---------- Make-way drag ---------- */
// Pointer events, not HTML5 drag and drop: the native loop on Windows swallows the wheel and fires
// `dragover` only every few frames. The board is measured once when the drag starts (tierDrag.ts);
// while it moves, the other chips and the tier rows below only get transforms, so nothing is laid out
// again. On release the one chip node moves, the transforms drop, and the ranking is saved.

/** Pixels the pointer must travel before a press becomes a drag (a plain click stays a click). */
const DRAG_THRESHOLD = 4;
/** Landing animation of the ghost into its new slot. */
const LAND_MS = 140;

interface ChipDrag {
  id: number;
  pointerId: number;
  startX: number;
  startY: number;
  /** Pointer in client coordinates. */
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  chip: HTMLElement;
  started: boolean;
  board: HTMLElement;
  scroller: HTMLElement | null;
  ghost: HTMLElement | null;
  slot: HTMLElement | null;
  /** Board origin (client) and scroll position when the board was measured. */
  originX: number;
  originY: number;
  scroll0: number;
  scrollerTop: number;
  scrollerBottom: number;
  grids: TierGrid[];
  sections: HTMLElement[];
  chips: Map<number, HTMLElement>;
  tier: string | null;
  index: number | null;
  target: DropTarget | null;
  orders: Map<string, number[]>;
  offsets: number[];
  shifted: Set<number>;
  frame: number;
}
let drag: ChipDrag | null = null;
/** Finishes a ghost still flying into its slot. */
let landing: (() => void) | null = null;

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

function measure(d: ChipDrag) {
  const b = d.board.getBoundingClientRect();
  d.originX = b.left;
  d.originY = b.top;
  d.scroll0 = d.scroller?.scrollTop ?? 0;
  const sr = d.scroller?.getBoundingClientRect();
  d.scrollerTop = sr?.top ?? 0;
  d.scrollerBottom = sr?.bottom ?? window.innerHeight;
  d.sections = [...d.board.querySelectorAll<HTMLElement>(".tier")];
  d.chips = new Map();
  d.grids = d.sections.map((sec) => {
    const box = sec.querySelector<HTMLElement>(".chips")!;
    const r = sec.getBoundingClientRect();
    const collapsed = sec.classList.contains("folded");
    const tier = sec.dataset.t ?? "";
    // The whole tier, never only what a search rings: the drop and its scores use every neighbour.
    const ids = dragTierIds(state.profileList, tier);
    const cells = [...box.querySelectorAll<HTMLElement>(":scope > .chip")];
    for (const el of cells) d.chips.set(Number(el.dataset.id), el);
    const cs = getComputedStyle(box);
    const tracks = cs.gridTemplateColumns.split(" ").filter((t) => t && t !== "none");
    const br = box.getBoundingClientRect();
    const first = cells[0]?.getBoundingClientRect();
    return {
      tier,
      x0: br.left - b.left,
      y0: br.top - b.top,
      cols: Math.max(1, tracks.length),
      cellW: first?.width ?? (parseFloat(tracks[0] ?? "") || 146),
      cellH: first?.height ?? 36,
      gapX: parseFloat(cs.columnGap) || 0,
      gapY: parseFloat(cs.rowGap) || 0,
      top: r.top - b.top,
      bottom: r.bottom - b.top,
      left: r.left - b.left,
      right: r.right - b.left,
      ids,
      collapsed,
    };
  });
  d.offsets = d.grids.map(() => 0);
  d.orders = previewOrders(d.grids, d.id, null);
}

/** Pointer in board coordinates as measured at drag start (scrolling since then included). */
function boardPoint(d: ChipDrag): { x: number; y: number } {
  const scrolled = (d.scroller?.scrollTop ?? 0) - d.scroll0;
  return { x: d.x - d.originX, y: d.y - d.originY + scrolled };
}

function startDrag(d: ChipDrag) {
  // A ghost still landing from the previous drop would be measured mid-flight.
  landing?.();
  // A menu opened from a chip describes the board before the drag.
  closeMenu(false);
  measure(d);
  // The card starts in its own slot, so the first move is judged from there.
  const home = d.grids.find((g) => g.ids.includes(d.id));
  d.tier = home?.tier ?? null;
  d.index = home ? home.ids.indexOf(d.id) : null;
  const r = d.chip.getBoundingClientRect();
  const ghost = d.chip.cloneNode(true) as HTMLElement;
  ghost.className = "chip chip-ghost";
  ghost.removeAttribute("title");
  ghost.removeAttribute("tabindex");
  ghost.style.width = `${r.width}px`;
  ghost.style.height = `${r.height}px`;
  document.body.append(ghost);
  const slot = document.createElement("div");
  slot.className = "drop-slot";
  slot.hidden = true;
  d.board.append(slot);
  d.ghost = ghost;
  d.slot = slot;
  d.started = true;
  d.chip.classList.add("drag-src");
  d.board.classList.add("dragging");
  document.body.classList.add("chip-dragging");
  d.scroller?.addEventListener("scroll", scheduleFrame, { passive: true });
  window.addEventListener("resize", onDragCancel);
  // A release outside the window still ends the drag.
  try {
    d.board.setPointerCapture(d.pointerId);
  } catch {
    // The pointer is already gone; pointercancel or blur ends the drag.
  }
}

function scheduleFrame() {
  if (drag?.started && !drag.frame) drag.frame = requestAnimationFrame(dragFrame);
}

function dragFrame() {
  const d = drag;
  if (!d?.ghost) return;
  d.frame = 0;
  d.ghost.style.transform = `translate3d(${d.x - d.offsetX}px, ${d.y - d.offsetY}px, 0)`;
  if (d.scroller) {
    const speed = edgeScrollSpeed(d.y, d.scrollerTop, d.scrollerBottom);
    const before = d.scroller.scrollTop;
    if (speed) d.scroller.scrollTop = before + speed;
    // Keep scrolling while the pointer rests in the edge band and the page can still move.
    if (d.scroller.scrollTop !== before) scheduleFrame();
  }
  updateTarget(d);
}

function sameTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  return a === b || (!!a && !!b && a.tier === b.tier && a.index === b.index);
}

function updateTarget(d: ChipDrag) {
  const p = boardPoint(d);
  const tier = pickTier(d.grids, d.offsets, p.x, p.y, d.tier);
  let target: DropTarget | null = null;
  if (tier) {
    const gi = d.grids.findIndex((g) => g.tier === tier);
    const g = d.grids[gi];
    const n = g.ids.filter((id) => id !== d.id).length;
    // The grid is drawn shifted by its row offset; compare in its own frame.
    const py = p.y - d.offsets[gi];
    const index = cardInsertIndex(g, n, p.x, py, p.x - d.offsetX, py - d.offsetY, d.tier === tier ? d.index : null);
    target = { tier, index };
  }
  d.tier = tier;
  d.index = target?.index ?? null;
  if (sameTarget(target, d.target)) return;
  d.target = target;
  d.orders = previewOrders(d.grids, d.id, target);
  d.offsets = tierOffsets(d.grids, d.orders);
  paintPreview(d);
}

/** Move the other chips and the tier rows to where the drop would put them; transforms only. */
function paintPreview(d: ChipDrag) {
  const shifts = cellShifts(d.grids, d.orders, d.id);
  for (const id of d.shifted) {
    if (!shifts.has(id)) d.chips.get(id)?.style.removeProperty("transform");
  }
  d.shifted = new Set(shifts.keys());
  for (const [id, s] of shifts) {
    const el = d.chips.get(id);
    if (el) el.style.transform = `translate3d(${s.dx}px, ${s.dy}px, 0)`;
  }
  d.sections.forEach((sec, i) => {
    const off = d.offsets[i];
    if (off) sec.style.transform = `translate3d(0, ${off}px, 0)`;
    else sec.style.removeProperty("transform");
    sec.classList.toggle("drop-over", !!d.target && d.target.tier === d.grids[i].tier);
  });
  const slot = d.slot;
  if (!slot) return;
  const gi = d.target ? d.grids.findIndex((g) => g.tier === d.target!.tier) : -1;
  const g = d.grids[gi];
  if (!g || g.collapsed) {
    slot.hidden = true;
    return;
  }
  const at = (d.orders.get(g.tier) ?? []).indexOf(d.id);
  const pos = cellPos(g, Math.max(0, at));
  slot.hidden = false;
  slot.style.width = `${g.cellW}px`;
  slot.style.height = `${g.cellH}px`;
  slot.style.transform = `translate3d(${pos.x}px, ${pos.y + d.offsets[gi]}px, 0)`;
}

function detachDragListeners() {
  window.removeEventListener("pointermove", onDragMove);
  window.removeEventListener("pointerup", onDragUp);
  window.removeEventListener("pointercancel", onDragCancel);
  window.removeEventListener("keydown", onDragKey, true);
  window.removeEventListener("blur", onDragCancel);
  window.removeEventListener("resize", onDragCancel);
}

/** Drop the preview transforms without animating them back. */
function clearPreview(d: ChipDrag) {
  d.board.classList.add("drag-settle");
  for (const id of d.shifted) d.chips.get(id)?.style.removeProperty("transform");
  for (const sec of d.sections) {
    sec.style.removeProperty("transform");
    sec.classList.remove("drop-over");
  }
  d.slot?.remove();
  d.board.classList.remove("dragging");
  document.body.classList.remove("chip-dragging");
}

/** Fly the ghost into the chip's slot, then show the chip again. */
function land(d: ChipDrag, instant: boolean) {
  const ghost = d.ghost;
  const chip = d.chip;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    if (landing === finish) landing = null;
    ghost?.remove();
    chip.classList.remove("drag-src");
    d.board.classList.remove("drag-settle");
  };
  if (!ghost || instant || reducedMotion() || !chip.isConnected) {
    finish();
    return;
  }
  // Read after the DOM move so the slot is where the chip now sits.
  void d.board.offsetWidth;
  d.board.classList.remove("drag-settle");
  const r = chip.getBoundingClientRect();
  ghost.classList.add("landing");
  ghost.style.transform = `translate3d(${r.left}px, ${r.top}px, 0)`;
  ghost.addEventListener("transitionend", finish, { once: true });
  setTimeout(finish, LAND_MS + 80);
  landing = finish;
}

/** Tear the drag down; with `commit`, move the chip to the slot the preview showed and save. */
function endDrag(commit: boolean, instant = false) {
  const d = drag;
  if (!d) return;
  drag = null;
  detachDragListeners();
  if (!d.started) return;
  if (d.frame) cancelAnimationFrame(d.frame);
  d.scroller?.removeEventListener("scroll", scheduleFrame);
  if (d.board.hasPointerCapture?.(d.pointerId)) d.board.releasePointerCapture(d.pointerId);
  const target = commit ? d.target : null;
  clearPreview(d);
  const champ = state.profileList.find((c) => c.id === d.id);
  if (target && champ) {
    const beforeId = beforeIdFor(d.orders, target, d.id);
    const box = d.sections.find((s) => s.dataset.t === target.tier)?.querySelector<HTMLElement>(".chips");
    const changed = champ.t !== target.tier;
    const label = changed ? `已把${champ.n}移到${target.tier}` : `已調整${champ.n}的順位`;
    editRanking(label, () => void moveChampion(state.profileList, d.id, target.tier, beforeId), {
      focusId: d.id,
      boardPatched: true,
      beforeRender: () => {
        // Same move in the DOM: one node, no rebuild.
        if (box) box.insertBefore(d.chip, beforeId != null ? d.chips.get(beforeId) ?? null : null);
      },
    });
  }
  land(d, instant);
}

function onDragMove(e: PointerEvent) {
  const d = drag;
  if (!d || e.pointerId !== d.pointerId) return;
  d.x = e.clientX;
  d.y = e.clientY;
  if (!d.started) {
    if (Math.hypot(d.x - d.startX, d.y - d.startY) < DRAG_THRESHOLD) return;
    startDrag(d);
  }
  scheduleFrame();
}

function onDragUp(e: PointerEvent) {
  const d = drag;
  if (!d || e.pointerId !== d.pointerId) return;
  if (d.started) {
    d.x = e.clientX;
    d.y = e.clientY;
    updateTarget(d);
  }
  endDrag(true);
}

function onDragCancel() {
  endDrag(false);
}

function onDragKey(e: KeyboardEvent) {
  if (e.key === "Escape" && drag?.started) {
    e.preventDefault();
    e.stopPropagation();
    endDrag(false);
  }
}

/** Drop a drag in progress (the board is about to change under it). Safe to call any time. */
export function cancelDrag() {
  endDrag(false, true);
  landing?.();
}

/* ---------- Chip menu: flags and 移到 ---------- */

function setFlag(id: number, flag: string) {
  const c = state.profileList.find((x) => x.id === id);
  if (!c || c.f === flag) return;
  const label = flag ? `${c.n}標為「${FLAG_NAME[flag]}」` : `已取消${c.n}的「${FLAG_NAME[c.f]}」`;
  editRanking(label, () => (c.f = flag), { focusId: id });
  pulseChip(id);
}

function moveToTier(id: number, tier: string) {
  const list = state.profileList;
  const c = list.find((x) => x.id === id);
  if (!c || c.t === tier) return;
  editRanking(
    `已把${c.n}移到${tier}`,
    () => {
      list.splice(list.indexOf(c), 1);
      c.t = tier;
      list.splice(findTierInsertIndex(list, tier), 0, c);
    },
    { focusId: id }
  );
  pulseChip(id);
}

function chipMenuEntries(c: TierChampion): MenuEntry[] {
  return [
    { heading: c.n },
    ...FLAG_KEYS.map((f) => ({
      label: FLAG_NAME[f],
      icon: FLAG_ICON[f],
      checked: c.f === f,
      onSelect: () => setFlag(c.id, c.f === f ? "" : f),
    })),
    { separator: true },
    { heading: "移到" },
    ...TIER_ORDER.filter((t) => t !== c.t).map((t) => ({ label: t, dot: TIER_CLASS[t], onSelect: () => moveToTier(c.id, t) })),
  ];
}

function openChipMenu(chip: HTMLElement, x: number, y: number) {
  const c = state.profileList.find((x2) => x2.id === Number(chip.dataset.id));
  if (!c) return;
  openMenu(chipMenuEntries(c), { x, y }, { returnFocus: chip, label: `${c.n} 選單` });
}

/* ---------- ⋯ menu: bulk actions (undoable, so no confirm) ---------- */

async function seedFromMastery() {
  let mastery: ChampionMasteryItem[];
  try {
    mastery = await invoke<ChampionMasteryItem[]>("get_champion_mastery");
  } catch (err) {
    addLog("err", "讀取帳號專精失敗", `請確認已開啟英雄聯盟大廳（${String(err)}）`);
    deps.toast("讀不到帳號專精，請先開啟並登入客戶端");
    return;
  }
  if (!Array.isArray(mastery) || mastery.length === 0) {
    addLog("skip", "尚無專精資料可匯入", "請確認英雄聯盟客戶端已開啟並登入帳號");
    deps.toast("這個帳號還沒有專精資料");
    return;
  }
  let seed: ReturnType<typeof seedTiersFromMastery> | null = null;
  const changed = editRanking(
    "已依帳號專精初排",
    () => {
      seed = seedTiersFromMastery(state.profileList, mastery);
      state.profileList = seed.list;
    },
    { version: { reason: "mastery-seed" }, saveNow: true }
  );
  const s = seed as ReturnType<typeof seedTiersFromMastery> | null;
  if (changed && s) {
    addLog(
      "act",
      "已依帳號專精初排",
      `${s.played} 隻有專精紀錄（本命 ${s.counts.本命}、愛角 ${s.counts.愛角}、順手 ${s.counts.順手}），${s.unplayed} 隻沒玩過的留在未分類`
    );
  }
}

function sortUnrankedByName() {
  const list = state.profileList;
  editRanking("未分類已依名稱排列", () => {
    const unranked = list.filter((c) => c.t === UNRANKED).sort((a, b) => a.n.localeCompare(b.n, "zh-Hant"));
    let k = 0;
    list.forEach((c, i) => {
      if (c.t === UNRANKED) list[i] = unranked[k++];
    });
  });
}

function resetAll() {
  editRanking(
    "已全部重置",
    () => {
      for (const c of state.profileList) {
        c.t = UNRANKED;
        c.f = "";
      }
      state.profileList.sort((a, b) => a.n.localeCompare(b.n, "zh-Hant"));
    },
    { version: { reason: "reset" }, saveNow: true }
  );
}

function moreEntries(): MenuEntry[] {
  return [
    { label: "依帳號專精初排", onSelect: () => void seedFromMastery() },
    { label: "未分類依名稱排列", disabled: !state.profileList.some((c) => c.t === UNRANKED), onSelect: sortUnrankedByName },
    { separator: true },
    { label: "全部重置", danger: true, onSelect: resetAll },
  ];
}

/* ---------- 整理排序 mode ---------- */

/** Board ↔ 整理排序: the header swaps its tools, the board waits hidden until it shows again. */
export function setSortMode(on: boolean) {
  cancelDrag();
  boardHidden = on;
  const toggle = (id: string, hidden: boolean) => {
    const el = document.getElementById(id);
    if (el) el.hidden = hidden;
  };
  toggle("tiers", on);
  toggle("heroTools", on);
  toggle("sortView", !on);
  toggle("sortTools", !on);
  if (!on && boardStale) renderTiers();
}

/* ---------- Wiring ---------- */

export function initHeroPage(d: HeroPageDeps) {
  deps = d;
  const board = document.getElementById("tiers");
  board?.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || drag) return;
    const chip = (e.target as HTMLElement).closest<HTMLElement>(".chip");
    if (!chip) return;
    const r = chip.getBoundingClientRect();
    drag = {
      id: Number(chip.dataset.id),
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      offsetX: e.clientX - r.left,
      offsetY: e.clientY - r.top,
      chip,
      started: false,
      board,
      scroller: board.closest<HTMLElement>(".content"),
      ghost: null,
      slot: null,
      originX: 0,
      originY: 0,
      scroll0: 0,
      scrollerTop: 0,
      scrollerBottom: 0,
      grids: [],
      sections: [],
      chips: new Map(),
      tier: null,
      index: null,
      target: null,
      orders: new Map(),
      offsets: [],
      shifted: new Set(),
      frame: 0,
    };
    window.addEventListener("pointermove", onDragMove);
    window.addEventListener("pointerup", onDragUp);
    window.addEventListener("pointercancel", onDragCancel);
    window.addEventListener("keydown", onDragKey, true);
    window.addEventListener("blur", onDragCancel);
  });
  board?.addEventListener("contextmenu", (e) => {
    const chip = (e.target as HTMLElement).closest<HTMLElement>(".chip");
    if (!chip || drag?.started) return;
    e.preventDefault();
    openChipMenu(chip, e.clientX, e.clientY);
  });
  board?.addEventListener("keydown", (e) => {
    const chip = (e.target as HTMLElement).closest<HTMLElement>(".chip");
    if (!chip) return;
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const r = chip.getBoundingClientRect();
      openChipMenu(chip, r.left + 8, r.bottom + 4);
    }
  });
  board?.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "seed") void seedFromMastery();
    else if (act === "sort") deps.openSort("classify");
    else if (t.closest(".tier-fold")) {
      unrankedOpen = !unrankedOpen;
      applySearch();
    }
  });
  const search = document.getElementById("search");
  search?.addEventListener("input", () => {
    cancelDrag();
    applySearch(true);
  });
  search?.addEventListener("keydown", onSearchKey);
  const more = document.getElementById("heroMoreBtn");
  more?.addEventListener("click", () => toggleMenu(more, moreEntries, { alignEnd: true, label: "更多" }));
  document.getElementById("btnSortOpen")?.addEventListener("click", () => deps.openSort(isUnsorted() || state.profileList.some((c) => c.t === UNRANKED) ? "classify" : "order"));
}
