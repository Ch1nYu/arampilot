import { invoke } from "@tauri-apps/api/core";
import { backupBeforeBulkEdit } from "./backup";
import {
  draftVotes,
  eloMap,
  pkComparisonsMap,
  resetDraft,
  resetFlashState,
  syncBattlePool,
  syncFlashPool,
} from "./battle";
import { matchesChampion } from "./championSearch";
import { confirmDialog } from "./dialogs";
import { activeSegValue, stepperValue } from "./formControls";
import { escapeHtml, img } from "./html";
import { addLog } from "./logs";
import { state } from "./state";
import { calculateScores, FLAG_ICON, FLAG_NAME, FLAGS, TIERS, UNRANKED_BASELINE_SCORE } from "./tiers";
import { dropSlot, edgeScrollSpeed, moveChampion, type ChipBox, type DropSlot } from "./tierDrag";
import type { ChampionMasteryItem, TierChampion } from "./types";

/** Hooks that stay in main.ts and are handed over by the two init calls. */
export interface HeroPageDeps {
  debouncedSaveConfig: () => void;
}
let deps: HeroPageDeps;

/* ---------- Champions & Tiers Data ---------- */

function chipHtml(c: TierChampion, score: number | null | undefined): string {
  const flag = FLAG_NAME[c.f];
  const tip = `${c.n}${flag ? `（${flag}）` : ""} · 右鍵設定標記`;
  const mark = flag ? `<i class="fl" aria-label="${flag}">${FLAG_ICON[c.f]}</i>` : "";
  return `<div class="chip" data-id="${c.id}" title="${escapeHtml(tip)}"><span class="av">${img(c.id, c.n)}${mark}</span><span class="nm">${escapeHtml(c.n)}</span><span class="sc">${score ?? "—"}</span></div>`;
}

export function renderTiers() {
  const list = state.profileList;
  const sc = calculateScores(list);
  const container = document.getElementById("tiers");
  if (!container) return;

  container.innerHTML = TIERS.map(
    ([t, hi, lo]) => `
    <div class="tier" data-t="${t}">
      <div class="tier-label">${t}${hi != null ? `<small>${lo}–${hi}</small>` : ""}</div>
      <div class="tier-drop" data-t="${t}">${list
        .filter((c) => c.t === t)
        .map((c) => chipHtml(c, sc[c.id]))
        .join("")}</div>
    </div>`
  ).join("");
  // A re-render in the middle of a drag (icons refreshed, client names loaded) keeps the dragged chip dimmed.
  if (drag?.ghost) container.querySelector(`.chip[data-id="${drag.id}"]`)?.classList.add("dragging");

  applySearch();
  renderTradeSim();
}

function applySearch() {
  const q = (document.getElementById("search") as HTMLInputElement)?.value || "";
  const names = new Map(state.profileList.map((c) => [c.id, c.n]));
  document
    .getElementById("tiers")
    ?.querySelectorAll<HTMLElement>(".chip")
    .forEach((chip) => {
      const id = Number(chip.dataset.id);
      chip.classList.toggle("hide", !matchesChampion(q, id, names.get(id) ?? ""));
    });
}

/* ---------- Tier board drag ---------- */
// Pointer events instead of HTML5 drag and drop: the native drag loop on Windows swallows the mouse wheel
// and only fires `dragover` every few frames. Here the wheel scrolls as usual, the page scrolls by itself
// near the top and bottom edges, and all visual work runs once per animation frame with transforms only.

/** Pixels the pointer must travel before a press becomes a drag (a plain click stays a click). */
const DRAG_THRESHOLD = 4;
/** `.tier-drop` gap in CSS; drops between two chips aim at the middle of the gap. */
const CHIP_GAP = 6;

interface ChipDrag {
  id: number;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  chip: HTMLElement;
  /** Set once the press passed the threshold; until then nothing on screen changes. */
  ghost: HTMLElement | null;
  mark: HTMLElement | null;
  scroller: HTMLElement | null;
  zone: HTMLElement | null;
  slot: DropSlot | null;
  frame: number;
}
let drag: ChipDrag | null = null;

function scheduleDragFrame() {
  if (drag?.ghost && !drag.frame) drag.frame = requestAnimationFrame(dragFrame);
}

function dragFrame() {
  const d = drag;
  if (!d?.ghost) return;
  d.frame = 0;
  d.ghost.style.transform = `translate3d(${d.x - d.offsetX}px, ${d.y - d.offsetY}px, 0)`;
  if (d.scroller) {
    const r = d.scroller.getBoundingClientRect();
    const speed = edgeScrollSpeed(d.y, r.top, r.bottom);
    const before = d.scroller.scrollTop;
    if (speed) d.scroller.scrollTop = before + speed;
    // Keep scrolling while the pointer rests in the edge band and the page can still move.
    if (d.scroller.scrollTop !== before) scheduleDragFrame();
  }
  updateDropTarget(d);
}

/** Find the tier and slot under the pointer, then move the highlight and the insertion bar there. */
function updateDropTarget(d: ChipDrag) {
  const zone = (document.elementFromPoint(d.x, d.y) as HTMLElement | null)?.closest<HTMLElement>(".tier-drop") ?? null;
  if (zone !== d.zone) {
    d.zone?.classList.remove("over");
    zone?.classList.add("over");
    d.zone = zone;
  }
  if (!zone) {
    d.slot = null;
    if (d.mark) d.mark.hidden = true;
    return;
  }
  const boxes: ChipBox[] = [];
  zone.querySelectorAll<HTMLElement>(".chip").forEach((chip) => {
    const id = Number(chip.dataset.id);
    if (id === d.id) return;
    const r = chip.getBoundingClientRect();
    boxes.push({ id, left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  });
  const zr = zone.getBoundingClientRect();
  d.slot = dropSlot(boxes, d.x, d.y, CHIP_GAP, zr.left + CHIP_GAP, zr.top + CHIP_GAP);
  if (d.mark) {
    d.mark.hidden = false;
    d.mark.style.transform = `translate3d(${Math.round(d.slot.markX - 1)}px, ${Math.round(d.slot.markTop)}px, 0)`;
  }
}

function startDrag(d: ChipDrag) {
  const r = d.chip.getBoundingClientRect();
  const ghost = d.chip.cloneNode(true) as HTMLElement;
  ghost.classList.add("chip-ghost");
  ghost.classList.remove("hide");
  ghost.removeAttribute("title");
  ghost.style.width = `${r.width}px`;
  const mark = document.createElement("div");
  mark.className = "drop-mark";
  mark.hidden = true;
  mark.style.height = `${r.height}px`;
  document.body.append(ghost, mark);
  d.ghost = ghost;
  d.mark = mark;
  d.scroller = d.chip.closest<HTMLElement>(".content");
  d.scroller?.addEventListener("scroll", scheduleDragFrame, { passive: true });
  d.chip.classList.add("dragging");
  document.body.classList.add("chip-dragging");
  closeFlagMenu();
}

/** Tear down the drag; with `commit`, apply the drop the pointer is over. */
function endDrag(commit: boolean) {
  const d = drag;
  if (!d) return;
  drag = null;
  window.removeEventListener("pointermove", onDragMove);
  window.removeEventListener("pointerup", onDragUp);
  window.removeEventListener("pointercancel", onDragCancel);
  window.removeEventListener("keydown", onDragKey);
  window.removeEventListener("blur", onDragCancel);
  if (!d.ghost) return;
  if (d.frame) cancelAnimationFrame(d.frame);
  d.scroller?.removeEventListener("scroll", scheduleDragFrame);
  d.ghost.remove();
  d.mark?.remove();
  d.zone?.classList.remove("over");
  document.body.classList.remove("chip-dragging");
  const tier = d.zone?.dataset.t;
  if (commit && tier && d.slot && moveChampion(state.profileList, d.id, tier, d.slot.beforeId)) {
    renderTiers();
    deps.debouncedSaveConfig();
  } else {
    document.querySelector(`#tiers .chip[data-id="${d.id}"]`)?.classList.remove("dragging");
  }
}

function onDragMove(e: PointerEvent) {
  const d = drag;
  if (!d || e.pointerId !== d.pointerId) return;
  d.x = e.clientX;
  d.y = e.clientY;
  if (!d.ghost) {
    if (Math.hypot(d.x - d.startX, d.y - d.startY) < DRAG_THRESHOLD) return;
    startDrag(d);
  }
  scheduleDragFrame();
}

function onDragUp(e: PointerEvent) {
  const d = drag;
  if (!d || e.pointerId !== d.pointerId) return;
  if (d.ghost) {
    d.x = e.clientX;
    d.y = e.clientY;
    updateDropTarget(d);
  }
  endDrag(true);
}

function onDragCancel() {
  endDrag(false);
}

function onDragKey(e: KeyboardEvent) {
  if (e.key === "Escape") endDrag(false);
}

/* ---------- Flag menu (right click on a chip) ---------- */

let flagMenu: HTMLElement | null = null;
let flagMenuChampion: number | null = null;

function closeFlagMenu() {
  if (!flagMenu || flagMenu.hidden) return;
  flagMenu.hidden = true;
  flagMenuChampion = null;
}

function setChampionFlag(id: number, flag: string) {
  const champion = state.profileList.find((x) => x.id === id);
  if (!champion || champion.f === flag) return;
  champion.f = flag;
  renderTiers();
  deps.debouncedSaveConfig();
}

function ensureFlagMenu(): HTMLElement {
  if (flagMenu) return flagMenu;
  const menu = document.createElement("div");
  menu.className = "chip-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menu.innerHTML = `<div class="chip-menu-title"></div>${FLAGS.map(
    (f) => `<button type="button" role="menuitemradio" data-f="${f}">${f ? `${FLAG_ICON[f]} ${FLAG_NAME[f]}` : "不標記"}</button>`
  ).join("")}`;
  menu.addEventListener("click", (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>("[data-f]");
    if (!item || flagMenuChampion == null) return;
    const id = flagMenuChampion;
    closeFlagMenu();
    setChampionFlag(id, item.dataset.f ?? "");
  });
  menu.addEventListener("keydown", (e) => {
    const items = [...menu.querySelectorAll<HTMLButtonElement>("[data-f]")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : items.length - 1;
      items[(at + step) % items.length]?.focus();
    } else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      closeFlagMenu();
    }
  });
  document.body.append(menu);
  // Any press elsewhere, a scroll or losing the window closes it.
  document.addEventListener("pointerdown", (e) => {
    if (!menu.contains(e.target as Node)) closeFlagMenu();
  });
  document.querySelector(".content")?.addEventListener("scroll", closeFlagMenu, { passive: true });
  window.addEventListener("blur", closeFlagMenu);
  window.addEventListener("resize", closeFlagMenu);
  flagMenu = menu;
  return menu;
}

function openFlagMenu(id: number, x: number, y: number) {
  const champion = state.profileList.find((c) => c.id === id);
  if (!champion) return;
  const menu = ensureFlagMenu();
  flagMenuChampion = id;
  menu.querySelector(".chip-menu-title")!.textContent = champion.n;
  menu.querySelectorAll<HTMLElement>("[data-f]").forEach((item) => {
    item.setAttribute("aria-checked", String(item.dataset.f === champion.f));
  });
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8));
  menu.style.transform = `translate(${left}px, ${top}px)`;
  menu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
}

/** Register the tier board listeners; called where the section used to run. */
export function initTierBoard(d: HeroPageDeps) {
  deps = d;
  const tiersContainer = document.getElementById("tiers");
  tiersContainer?.addEventListener("pointerdown", (e) => {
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
      ghost: null,
      mark: null,
      scroller: null,
      zone: null,
      slot: null,
      frame: 0,
    };
    window.addEventListener("pointermove", onDragMove);
    window.addEventListener("pointerup", onDragUp);
    window.addEventListener("pointercancel", onDragCancel);
    window.addEventListener("keydown", onDragKey);
    window.addEventListener("blur", onDragCancel);
  });
  tiersContainer?.addEventListener("contextmenu", (e) => {
    const chip = (e.target as HTMLElement).closest<HTMLElement>(".chip");
    if (!chip || drag?.ghost) return;
    e.preventDefault();
    openFlagMenu(Number(chip.dataset.id), e.clientX, e.clientY);
  });
  document.getElementById("search")?.addEventListener("input", applySearch);
}

/* ---------- Trade Simulator ---------- */

let simMine: HTMLSelectElement | null = null;
let simOffer: HTMLSelectElement | null = null;
let simIsFriend: HTMLSelectElement | null = null;

export function fillTradeOptions() {
  if (!simMine || !simOffer) return;
  const list = state.profileList;
  const options = list.map((c) => `<option value="${c.id}">${escapeHtml(c.n)}</option>`).join("");
  const pick = (previous: string, preferredId: number, index: number) => {
    if (list.some((c) => String(c.id) === previous)) return previous;
    if (list.some((c) => c.id === preferredId)) return String(preferredId);
    return String(list[index]?.id ?? list[0]?.id ?? "");
  };
  const previousMine = simMine.value;
  const previousOffer = simOffer.value;
  simMine.innerHTML = options;
  simOffer.innerHTML = options;
  simMine.value = pick(previousMine, 81, 0); // Ezreal
  simOffer.value = pick(previousOffer, 267, 1); // Nami
}

export function renderTradeSim() {
  const mine = simMine;
  const offer = simOffer;
  if (!mine?.value || !offer?.value) return;
  const list = state.profileList;
  const sc = calculateScores(list);
  const myChamp = list.find((c) => c.id === +mine.value);
  const offerChamp = list.find((c) => c.id === +offer.value);
  if (!myChamp || !offerChamp) return;

  const th = stepperValue("thAccept", 10);
  const rejTier = (document.querySelector("#rejTier .on") as HTMLElement)?.dataset.v || "";
  const friendPolicy = activeSegValue("friendTradePolicy") || "manual";
  const isFriend = simIsFriend?.value === "1";
  const isMyHoldHigh = rejTier.length > 0 && rejTier.includes(myChamp.t);
  const label = (c: TierChampion, score: number) => `${c.n} (${c.t} ${score})`;

  let kind: "accept" | "reject" | "skip" = "skip";
  let why = "";

  if (myChamp.id === offerChamp.id) {
    kind = "skip";
    why = "同一隻英雄，無需交換";
  } else if (isFriend && friendPolicy === "auto_accept") {
    kind = "accept";
    why = `🤝 組排/好友換角特權：建議同意讓出【${myChamp.n}】換取【${offerChamp.n}】`;
  } else if (isFriend && friendPolicy === "manual") {
    kind = "skip";
    why = `🤝 組排/好友發起換角（想用【${offerChamp.n}】換你的【${myChamp.n}】），保留由你手動決定`;
  } else if (myChamp.f === "lock") {
    kind = "reject";
    why = `🔒 ${myChamp.n} 標記為【不換出】`;
  } else if (offerChamp.f === "nograb") {
    kind = "reject";
    why = `⛔ ${offerChamp.n} 標記為【不搶】`;
  } else if (myChamp.f === "give") {
    kind = "accept";
    why = `🎁 ${myChamp.n} 標記為【隨時可換】`;
  } else if (sc[offerChamp.id] == null) {
    if (isMyHoldHigh) {
      kind = "reject";
      why = `手上是【${myChamp.t}】等級英雄【${myChamp.n}】，自動拒絕未分類英雄【${offerChamp.n}】`;
    } else {
      kind = "skip";
      why = `對方英雄【${offerChamp.n}】未分類，保留手動決定`;
    }
  } else if (sc[myChamp.id] == null && (offerChamp.t === "封印" || offerChamp.t === "勉強")) {
    kind = "skip";
    why = `手上【${myChamp.n}】未分類，對方【${offerChamp.n}】為${offerChamp.t}，保留手動決定`;
  } else {
    const myScore = sc[myChamp.id] ?? UNRANKED_BASELINE_SCORE;
    const offerScore = sc[offerChamp.id] as number;
    const diff = offerScore - myScore;
    const reachThreshold = diff >= th;

    if (isMyHoldHigh && reachThreshold) {
      kind = "skip";
      why = `⚠️ 規則衝突：對方高出 +${diff} 分達接受門檻，但手上是【${myChamp.t}】，不自動覆蓋，留給你手動決定！`;
    } else if (reachThreshold) {
      kind = "accept";
      why = `${label(offerChamp, offerScore)} − ${label(myChamp, myScore)} = +${diff}，達到門檻 ${th} 分`;
    } else if (isMyHoldHigh) {
      kind = "reject";
      why = `手上是【${myChamp.t}】等級，設定為自動拒絕`;
    } else {
      kind = "skip";
      why = `${label(offerChamp, offerScore)} − ${label(myChamp, myScore)} = ${diff >= 0 ? "+" : ""}${diff}，未達門檻 ${th} 分，條件外留給手動處理`;
    }
  }

  const v = document.getElementById("verdict");
  if (v) {
    v.className = "verdict " + kind;
    v.innerHTML = `<span class="big">${{ accept: "接受", reject: "拒絕", skip: "不處理" }[kind]}</span><span class="why">${escapeHtml(
      why
    )}</span>`;
  }
}

/** Register the trade-simulator listeners; called where the section used to run. */
export function initTradeSim() {
  simMine = document.getElementById("simMine") as HTMLSelectElement | null;
  simOffer = document.getElementById("simOffer") as HTMLSelectElement | null;
  simIsFriend = document.getElementById("simIsFriend") as HTMLSelectElement | null;
  simMine?.addEventListener("change", renderTradeSim);
  simOffer?.addEventListener("change", renderTradeSim);
  simIsFriend?.addEventListener("change", renderTradeSim);
  document.getElementById("thAccept")?.addEventListener("change", renderTradeSim);
  document.getElementById("rejTier")?.addEventListener("change", renderTradeSim);
  document.getElementById("friendTradePolicy")?.addEventListener("change", renderTradeSim);
}

/* ---------- Priority Toolbar & Account Mastery Auto-Seed ---------- */
async function importMasteryToProfile() {
  try {
    const masteryList = await invoke<ChampionMasteryItem[]>("get_champion_mastery");
    if (!Array.isArray(masteryList) || masteryList.length === 0) {
      addLog("skip", "尚無專精資料可匯入", "請確認英雄聯盟客戶端已開啟並登入帳號");
      return;
    }
    const classified = state.profileList.filter((c) => c.t !== "未分類").length;
    if (classified > 0) {
      const ok = await confirmDialog(
        "依帳號專精重新初排？",
        `會覆蓋目前 ${classified} 隻已分類英雄的階層與順序，並把二選一權重重設為專精順序。執行前會先自動備份到 backups/。`,
        "備份並初排"
      );
      if (!ok) return;
    }
    if (!(await backupBeforeBulkEdit("mastery-seed", "專精初排"))) return;

    const masteryMap = new Map<number, ChampionMasteryItem>();
    for (const m of masteryList) {
      if (m.championId > 0 && m.championId < 10000) {
        masteryMap.set(m.championId, m);
      }
    }

    const list = state.profileList;
    const played = list
      .filter((c) => (masteryMap.get(c.id)?.championPoints ?? 0) > 0 && c.t !== "封印")
      .sort((a, b) => {
        const ma = masteryMap.get(a.id)!;
        const mb = masteryMap.get(b.id)!;
        if (mb.championPoints !== ma.championPoints) return mb.championPoints - ma.championPoints;
        if (mb.championLevel !== ma.championLevel) return mb.championLevel - ma.championLevel;
        return mb.lastPlayTime - ma.lastPlayTime;
      });

    const totalPlayed = played.length;
    const nBenming = Math.min(15, Math.max(3, Math.round(totalPlayed * 0.12)));
    const nAijiao = Math.min(25, Math.max(5, Math.round(totalPlayed * 0.22)));
    const nShunshou = Math.max(8, Math.round(totalPlayed * 0.36));

    played.forEach((c, idx) => {
      if (idx < nBenming) c.t = "本命";
      else if (idx < nBenming + nAijiao) c.t = "愛角";
      else if (idx < nBenming + nAijiao + nShunshou) c.t = "順手";
      else c.t = "勉強";
    });

    const unplayed = list
      .filter((c) => (masteryMap.get(c.id)?.championPoints ?? 0) <= 0 && c.t !== "封印")
      .sort((a, b) => a.n.localeCompare(b.n, "zh-Hant"));
    unplayed.forEach((c) => {
      c.t = "未分類";
    });
    const sealed = list.filter((c) => c.t === "封印");

    state.profileList = [...played, ...sealed, ...unplayed];

    // Seed ELO from mastery order so pairwise PK starts from the mastery ranking;
    // the old match counts described the replaced weights, so they restart too.
    state.profileList.forEach((c, idx) => {
      eloMap[c.id] = 1700 - idx * 2;
      pkComparisonsMap[c.id] = 0;
    });
    if (draftVotes > 0) {
      resetDraft();
      addLog("skip", "已放棄本輪二選一草稿", "專精初排已重設權重，草稿不再適用");
    }

    renderTiers();
    syncFlashPool();
    syncBattlePool();
    deps.debouncedSaveConfig();
    addLog(
      "act",
      "已依 LoL 帳號專精自動初排",
      `共匯入 ${totalPlayed} 位有專精紀錄之英雄（本命 ${nBenming} / 愛角 ${nAijiao} / 順手 ${Math.min(
        nShunshou,
        Math.max(0, totalPlayed - nBenming - nAijiao)
      )}），未遊玩 ${unplayed.length} 位保留於未分類`
    );
  } catch (err) {
    addLog("err", "讀取 LoL 帳號專精失敗", `請確認已開啟英雄聯盟大廳（${String(err)}）`);
  }
}

/** Register the priority toolbar listeners; called where the section used to run. */
export function initPriorityToolbar(d: HeroPageDeps) {
  deps = d;
  document.getElementById("btnImportMastery")?.addEventListener("click", () => {
    void importMasteryToProfile();
  });

  document.getElementById("btnResetTiers")?.addEventListener("click", async () => {
    const ok = await confirmDialog(
      "重置全部英雄分級？",
      "所有英雄會回到未分類、清除 🔒/🎁/⛔ 標記。二選一權重保留。執行前會先自動備份到 backups/。",
      "備份並重置"
    );
    if (!ok || !(await backupBeforeBulkEdit("reset-tiers", "重置"))) return;
    const list = state.profileList;
    list.forEach((c) => {
      c.t = "未分類";
      c.f = "";
    });
    list.sort((a, b) => a.n.localeCompare(b.n, "zh-Hant"));
    resetFlashState();
    renderTiers();
    syncFlashPool();
    syncBattlePool();
    deps.debouncedSaveConfig();
    addLog("act", "已重置英雄分級", `已將全部 ${list.length} 位英雄重置回未分類`);
  });

  document.getElementById("btnSortUnranked")?.addEventListener("click", () => {
    const list = state.profileList;
    const unranked = list.filter((c) => c.t === "未分類").sort((a, b) => a.n.localeCompare(b.n, "zh-Hant"));
    if (unranked.length === 0) return;
    let k = 0;
    list.forEach((c, i) => {
      if (c.t === "未分類") list[i] = unranked[k++];
    });
    renderTiers();
    syncFlashPool();
    deps.debouncedSaveConfig();
    addLog("act", "未分類英雄已重新排序", `已依名稱排列 ${unranked.length} 位未分類英雄`);
  });
}
