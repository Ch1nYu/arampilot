// The save switcher beside the 英雄 title and the 版本紀錄 side sheet.
// Click a row to switch, double-click (or ⋯ → 重新命名) to rename in place,
// ＋ 新增存檔 copies the current ranking. All changes go through rankingStore.

import { invoke } from "@tauri-apps/api/core";
import { confirmDialog } from "./dialogs";
import { escapeHtml } from "./html";
import { isMenuOpen, toggleMenu, updateMenu, type MenuEntry } from "./menu";
import { MAX_RANKING_SAVE_NAME } from "./rankingSaves";
import { activeSave, addSave, deleteSave, renameSave, restoreVersion, switchSave } from "./rankingStore";
import { versionReasonLabel, versionWhen, type RankingVersionMeta } from "./rankingVersions";
import { state } from "./state";

/** Save whose name is being edited in the open menu. */
let editing: string | null = null;

function saveEntries(): MenuEntry[] {
  const many = state.rankingSaves.length > 1;
  const rows: MenuEntry[] = state.rankingSaves.map((s) => {
    const on = s.id === state.activeRankingSave;
    if (editing === s.id) {
      return {
        label: s.name,
        checked: on,
        edit: {
          value: s.name,
          maxLength: MAX_RANKING_SAVE_NAME,
          commit: (value) => {
            editing = null;
            renameSave(s.id, value);
            updateMenu(saveEntries());
          },
          cancel: () => {
            editing = null;
            updateMenu(saveEntries());
          },
        },
      };
    }
    return {
      label: s.name,
      checked: on,
      onSelect: () => {
        if (!on) switchSave(s.id);
      },
      onDoubleClick: () => startRename(s.id),
      more: () => [
        { heading: s.name },
        { label: "重新命名", keepOpen: true, onSelect: () => startRename(s.id) },
        { separator: true },
        { label: "刪除", danger: true, disabled: !many, onSelect: () => void confirmDelete(s.id) },
      ],
    };
  });
  return [
    ...rows,
    { separator: true },
    { label: "新增存檔", icon: "i-plus", keepOpen: true, onSelect: newSave },
    { label: "版本紀錄", icon: "i-history", onSelect: () => void openHistory() },
  ];
}

function startRename(id: string) {
  editing = id;
  updateMenu(saveEntries());
}

function newSave() {
  const id = addSave();
  if (!id) return;
  // The copy is named 存檔 N; the name box opens right away to type a better one.
  startRename(id);
}

async function confirmDelete(id: string) {
  const save = state.rankingSaves.find((s) => s.id === id);
  if (!save) return;
  const ok = await confirmDialog(`刪除「${save.name}」？`, "這份存檔和它的版本紀錄會一起刪掉，刪了就回不來。", "刪除");
  if (ok) await deleteSave(id);
}

/** Name on the switcher button. */
export function renderSaveButton() {
  const name = document.getElementById("saveMenuName");
  const text = activeSave()?.name ?? "";
  if (name && name.textContent !== text) name.textContent = text;
}

/* ---------- 版本紀錄 ---------- */

let historyFor: string | null = null;
/** Bumped by every open: an older list (or error) arriving late is dropped. */
let historyRequest = 0;

function historyRow(v: RankingVersionMeta): string {
  const why = versionReasonLabel(v.reason, v.note);
  return `<div class="hist"><div class="hist-t"><div class="t">${escapeHtml(versionWhen(v.stamp))}</div><div class="why">${escapeHtml(why)} · 已分類 ${v.champions} 隻</div></div><button type="button" class="btn" data-restore="${escapeHtml(v.id)}" data-stamp="${escapeHtml(v.stamp)}">還原</button></div>`;
}

export async function openHistory() {
  const sheet = document.getElementById("historySheet");
  const title = document.getElementById("historyTitle");
  const body = document.getElementById("historyBody");
  const save = activeSave();
  if (!sheet || !title || !body || !save) return;
  historyFor = save.id;
  const request = ++historyRequest;
  title.textContent = `版本紀錄 · ${save.name}`;
  body.innerHTML = `<div class="hist now"><div class="hist-t"><div class="t">現在</div><div class="why">自動儲存中</div></div></div>`;
  sheet.hidden = false;
  document.getElementById("historyClose")?.focus({ preventScroll: true });
  let versions: RankingVersionMeta[] = [];
  try {
    versions = await invoke<RankingVersionMeta[]>("list_ranking_versions", { saveId: save.id });
  } catch (err) {
    if (request !== historyRequest || sheet.hidden) return;
    body.insertAdjacentHTML("beforeend", `<div class="hist-empty">讀不到版本紀錄：${escapeHtml(String(err))}</div>`);
    return;
  }
  // Closed or switched to another save while the list loaded.
  if (sheet.hidden || historyFor !== save.id || request !== historyRequest) return;
  body.insertAdjacentHTML(
    "beforeend",
    versions.length
      ? versions.map(historyRow).join("")
      : `<div class="hist-empty">還沒有版本。開 App、切換存檔、專精初排和全部重置之前，會各自動留一份。</div>`
  );
}

export function closeHistory() {
  const sheet = document.getElementById("historySheet");
  if (!sheet || sheet.hidden) return;
  sheet.hidden = true;
  historyFor = null;
  document.getElementById("saveMenuBtn")?.focus({ preventScroll: true });
}

/** The active save changed under an open sheet: its list no longer applies. */
export function syncHistorySheet() {
  if (historyFor && historyFor !== state.activeRankingSave) closeHistory();
}

export function initSaveMenu() {
  const btn = document.getElementById("saveMenuBtn");
  btn?.addEventListener("click", () => {
    editing = null;
    toggleMenu(btn, saveEntries, { label: "排序存檔" });
  });
  document.getElementById("historyClose")?.addEventListener("click", closeHistory);
  document.getElementById("historyBody")?.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-restore]");
    if (!b) return;
    closeHistory();
    void restoreVersion(b.dataset.restore ?? "", b.dataset.stamp ?? "");
  });
  document.getElementById("historySheet")?.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      closeHistory();
    }
  });
}

/** Re-render the open save menu after the saves changed from elsewhere (undo, config reload). */
export function refreshSaveMenu() {
  renderSaveButton();
  syncHistorySheet();
  const btn = document.getElementById("saveMenuBtn");
  if (isMenuOpen() && btn?.getAttribute("aria-expanded") === "true") {
    if (editing && !state.rankingSaves.some((s) => s.id === editing)) editing = null;
    updateMenu(saveEntries());
  }
}
