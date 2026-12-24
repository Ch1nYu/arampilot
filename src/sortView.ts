// 整理排序: two tabs over the hero page. 分階層 shows one champion at a time
// and puts it in a tier (keys 1–5); 排順序 orders one tier (binaryUi.ts).

import { focusOrderTier, initBinaryUi, orderKeyDown, renderOrder } from "./binaryUi";
import { setSortMode } from "./heroPage";
import { escapeHtml, img } from "./html";
import { isMenuOpen } from "./menu";
import { editRanking, undoRanking } from "./rankingStore";
import { state } from "./state";
import { findTierInsertIndex, TIER_CLASS } from "./tiers";
import type { TierChampion } from "./types";
import { isEditableTarget } from "./undoHistory";

export type SortTab = "classify" | "order";

const UNRANKED = "未分類";
const BUCKETS = ["本命", "愛角", "順手", "勉強", "封印"];

let open = false;
let tab: SortTab = "classify";
let scope: "unranked" | "all" = "unranked";
/** 未分類 scope: champions skipped this round. */
const skipped = new Set<number>();
/** 全部重看 scope: champions already looked at. */
const seen = new Set<number>();
let currentId: number | null = null;
let swapNext = false;

function pool(): TierChampion[] {
  const list = state.profileList;
  if (scope === "all") return list.filter((c) => !seen.has(c.id));
  let left = list.filter((c) => c.t === UNRANKED && !skipped.has(c.id));
  if (left.length === 0 && skipped.size > 0) {
    // Everything left was skipped: go round again.
    skipped.clear();
    left = list.filter((c) => c.t === UNRANKED);
  }
  return left;
}

function dot(tier: string): string {
  const cls = TIER_CLASS[tier];
  return `<i class="tdot${cls ? ` ${cls}` : ""}"></i>`;
}

function renderClassify() {
  const candidates = pool();
  if (currentId === null || !candidates.some((c) => c.id === currentId)) currentId = candidates[0]?.id ?? null;
  const c = candidates.find((x) => x.id === currentId) ?? null;
  const total = state.profileList.length;
  const left = document.getElementById("clsLeft");
  if (left) {
    left.textContent =
      scope === "unranked"
        ? `還剩 ${state.profileList.filter((x) => x.t === UNRANKED).length} 隻`
        : `${Math.min(seen.size + 1, total)} / ${total}`;
  }
  document.querySelectorAll<HTMLElement>("#clsScope [data-scope]").forEach((b) => {
    const on = b.dataset.scope === scope;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
  const card = document.getElementById("flashCard");
  const buckets = document.getElementById("flashBuckets");
  const skip = document.getElementById("flashSkip") as HTMLButtonElement | null;
  if (!card) return;
  if (!c) {
    card.innerHTML = `<b>${scope === "unranked" ? "未分類都分好了" : "全部看過了"}</b><button type="button" class="btn primary" data-go-order>接著排順序</button>`;
    card.removeAttribute("data-id");
    if (buckets) buckets.hidden = true;
    if (skip) skip.disabled = true;
    return;
  }
  if (buckets) buckets.hidden = false;
  if (skip) skip.disabled = false;
  card.dataset.id = String(c.id);
  card.innerHTML = `${img(c.id, c.n)}<b>${escapeHtml(c.n)}</b>${c.t !== UNRANKED ? `<span class="cur">${dot(c.t)}目前在${c.t}</span>` : ""}`;
  if (swapNext) {
    card.classList.remove("swap");
    void card.offsetWidth;
    card.classList.add("swap");
  }
  swapNext = false;
}

function classify(tier: string) {
  const c = state.profileList.find((x) => x.id === currentId);
  if (!c) return;
  const bucket = document.querySelector<HTMLElement>(`#flashBuckets [data-tier="${tier}"]`);
  bucket?.classList.add("hit");
  setTimeout(() => bucket?.classList.remove("hit"), 120);
  seen.add(c.id);
  skipped.delete(c.id);
  swapNext = true;
  if (c.t === tier) {
    // Re-confirming the tier it already has keeps its place.
    renderSortView();
    return;
  }
  const list = state.profileList;
  editRanking(
    `${c.n}分到${tier}`,
    () => {
      list.splice(list.indexOf(c), 1);
      c.t = tier;
      list.splice(findTierInsertIndex(list, tier), 0, c);
    },
    { focusId: c.id, quiet: true }
  );
}

function skipCurrent() {
  if (currentId === null) return;
  if (scope === "unranked") skipped.add(currentId);
  else seen.add(currentId);
  currentId = null;
  swapNext = true;
  renderSortView();
}

/** An undo or redo just applied: show the champion it was about again. */
export function onRankingStep(focusId: number | undefined) {
  if (!open || tab !== "classify" || focusId === undefined) return;
  seen.delete(focusId);
  skipped.delete(focusId);
  if (pool().some((c) => c.id === focusId)) {
    currentId = focusId;
    swapNext = true;
    renderClassify();
  }
}

/* ---------- Shell ---------- */

/** A view swap can hide the focused button: move the focus to a control that is still shown. */
function moveHiddenFocus(selector: string) {
  if (document.activeElement?.closest("[hidden]")) document.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
}

function setTab(next: SortTab) {
  tab = next;
  document.querySelectorAll<HTMLElement>("#sortTabs [data-sort-tab]").forEach((b) => {
    const on = b.dataset.sortTab === next;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
  });
  const cls = document.getElementById("stClassify");
  const ord = document.getElementById("stOrder");
  if (cls) cls.hidden = next !== "classify";
  if (ord) ord.hidden = next !== "order";
  if (next === "order") focusOrderTier();
  renderSortView();
  moveHiddenFocus("#sortTabs .on");
}

export function openSort(next: SortTab) {
  open = true;
  setSortMode(true);
  setTab(next);
}

export function closeSort() {
  if (!open) return;
  open = false;
  setSortMode(false);
  moveHiddenFocus("#btnSortOpen");
}

/** Repaint the visible tab; no-op while 整理排序 is closed. */
export function renderSortView() {
  if (!open) return;
  if (tab === "classify") renderClassify();
  else renderOrder();
}

function onKey(e: KeyboardEvent) {
  if (!open || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
  if (!document.getElementById("p-hero")?.classList.contains("on")) return;
  if (isEditableTarget(e.target) || isMenuOpen() || document.querySelector(".confirm-overlay")) return;
  // Space and arrows on a focused button would also click or scroll; the keys belong to the sorter.
  let used = false;
  if (e.key === "Escape") {
    closeSort();
    used = true;
  } else if (tab === "order") used = orderKeyDown(e);
  else if (/^[1-5]$/.test(e.key)) {
    classify(BUCKETS[Number(e.key) - 1]);
    used = true;
  } else if (e.key === " ") {
    skipCurrent();
    used = true;
  } else if (e.key === "Backspace") {
    undoRanking();
    used = true;
  }
  if (used) e.preventDefault();
}

export function initSortView() {
  const buckets = document.getElementById("flashBuckets");
  if (buckets) {
    buckets.innerHTML = BUCKETS.map(
      (t, i) => `<button type="button" class="bucket" data-tier="${t}"><span class="k">${i + 1}</span>${dot(t)}${t}</button>`
    ).join("");
    buckets.addEventListener("click", (e) => {
      const tier = (e.target as HTMLElement).closest<HTMLElement>("[data-tier]")?.dataset.tier;
      if (tier) classify(tier);
    });
  }
  document.getElementById("flashCard")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("[data-go-order]")) setTab("order");
  });
  document.getElementById("flashSkip")?.addEventListener("click", skipCurrent);
  document.getElementById("flashUndo")?.addEventListener("click", () => undoRanking());
  document.getElementById("clsScope")?.addEventListener("click", (e) => {
    const next = (e.target as HTMLElement).closest<HTMLElement>("[data-scope]")?.dataset.scope;
    if (next !== "unranked" && next !== "all") return;
    scope = next;
    skipped.clear();
    seen.clear();
    currentId = null;
    swapNext = true;
    renderClassify();
  });
  document.getElementById("sortTabs")?.addEventListener("click", (e) => {
    const next = (e.target as HTMLElement).closest<HTMLElement>("[data-sort-tab]")?.dataset.sortTab;
    if (next === "classify" || next === "order") setTab(next);
  });
  document.getElementById("btnSortDone")?.addEventListener("click", closeSort);
  document.addEventListener("keydown", onKey);
  initBinaryUi();
}

/** The ranking was replaced from outside (config reload): forget who was skipped or seen. */
export function resetSortProgress() {
  skipped.clear();
  seen.clear();
  currentId = null;
}
