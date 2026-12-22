// The working ranking and every way to change it. Each edit goes through
// `editRanking`, so it is undoable (Ctrl+Z / Ctrl+Shift+Z), autosaved, and
// announced in a toast. Save switching, new saves, deletes and version
// restores live here too, because they swap the working ranking.
//
// Undo unit: the working ranking (order, tier, flag, elo, matches) plus the
// active save id, captured and restored together (undoHistory.ts).

import { invoke } from "@tauri-apps/api/core";
import { backupStamp } from "./backup";
import { addLog } from "./logs";
import {
  captureLive,
  MAX_RANKING_SAVE_NAME,
  MAX_RANKING_SAVES,
  newSaveId,
  nextSaveName,
  normalizeItems,
  restoreSave,
  type RankingSave,
  type RankingSaveItem,
} from "./rankingSaves";
import { eloMap, pkComparisonsMap, replaceWeights } from "./rankingWeights";
import { versionWhen } from "./rankingVersions";
import { state } from "./state";
import type { ProfileItemConfig } from "./types";
import { sameItems, sameSnapshot, UndoHistory, type RankingSnapshot, type UndoEntry } from "./undoHistory";

export interface RankingStoreDeps {
  /**
   * Repaint everything that shows the ranking: board, sort view, save menu, trade check.
   * `boardPatched`: the board DOM already shows the change (a drop), refresh its numbers only.
   */
  render: (opts?: { boardPatched?: boolean }) => void;
  /** Debounced autosave. */
  save: () => void;
  /** Write now. */
  saveNow: () => Promise<boolean>;
  /** Write a pending debounced edit now (no-op when none waits). */
  flush: () => Promise<void>;
  /** Drop a drag in progress: the board it measured is about to change. */
  cancelDrag: () => void;
  /** Toast with an optional 復原 / 重做 button. */
  toast: (text: string, action: "undo" | "redo" | null) => void;
  /** After undo / redo applied a snapshot. */
  onApplied?: (entry: UndoEntry<RankingSnapshot>, dir: "undo" | "redo") => void;
}

let deps: RankingStoreDeps | null = null;
const history = new UndoHistory<RankingSnapshot>();
/** Set by every ranking change; main.ts shows ✓ 已儲存 beside the save name after the next write. */
let editedSinceSave = false;

export function initRankingStore(d: RankingStoreDeps) {
  deps = d;
}

function need(): RankingStoreDeps {
  if (!deps) throw new Error("ranking store not initialised");
  return deps;
}

/** Save item → config item; the remembered secondary spell stays per champion. */
export function toProfileItemConfig(item: RankingSaveItem): ProfileItemConfig {
  const out: ProfileItemConfig = { id: item.id, name: item.name, tier: item.tier, flag: item.flag };
  if (item.elo !== undefined) out.elo = item.elo;
  if (item.matches !== undefined) out.matches = item.matches;
  return out;
}

export function activeSave(): RankingSave | undefined {
  return state.rankingSaves.find((s) => s.id === state.activeRankingSave);
}

export function captureWorking(): RankingSaveItem[] {
  return captureLive(state.profileList, eloMap, pkComparisonsMap);
}

export function snapshotNow(): RankingSnapshot {
  return { activeId: state.activeRankingSave, items: captureWorking() };
}

/** Every save as written to the config: the active one carries the working ranking. */
export function savesForConfig(): { id: string; name: string; items: ProfileItemConfig[] }[] {
  const working = captureWorking();
  return state.rankingSaves.map((s) => ({
    id: s.id,
    name: s.name,
    items: (s.id === state.activeRankingSave ? working : s.items).map(toProfileItemConfig),
  }));
}

/** Load `snapshot` as the working ranking; the save being left keeps what it showed. */
export function applySnapshot(snapshot: RankingSnapshot) {
  const leaving = activeSave();
  if (leaving) leaving.items = captureWorking();
  const target = state.rankingSaves.find((s) => s.id === snapshot.activeId) ?? leaving;
  if (target) state.activeRankingSave = target.id;
  const restored = restoreSave(snapshot.items, state.profileList);
  state.profileList = restored.list;
  replaceWeights(eloMap, restored.elo);
  replaceWeights(pkComparisonsMap, restored.matches);
  if (target) target.items = captureWorking();
}

/** Push one version of a save's ranking; failures are logged, never thrown. */
export async function pushVersion(saveId: string, reason: string, items: RankingSaveItem[], note = ""): Promise<void> {
  if (!saveId) return;
  try {
    await invoke<boolean>("push_ranking_version", {
      saveId,
      stamp: backupStamp(),
      reason,
      note,
      items: items.map(toProfileItemConfig),
    });
  } catch (err) {
    addLog("err", "版本紀錄寫入失敗", String(err));
  }
}

export interface EditOptions {
  /** Champion the edit is about (the flash card returns to it on undo). */
  focusId?: number;
  /** Take a version of the ranking before a big edit. */
  version?: { reason: string; note?: string };
  /** Write now instead of through the debounce. */
  saveNow?: boolean;
  /** No toast (rapid repeated actions that show their own feedback). */
  quiet?: boolean;
  /** The caller already moved the board DOM (in `beforeRender`); skip the board rebuild. */
  boardPatched?: boolean;
  /** Runs after the change is recorded and before the repaint. */
  beforeRender?: () => void;
}

/**
 * Run one ranking edit. `mutate` changes `state.profileList` (and/or the active
 * save); when nothing actually changed it is not recorded. Returns whether it changed.
 */
export function editRanking(label: string, mutate: () => void, opts: EditOptions = {}): boolean {
  const d = need();
  const before = snapshotNow();
  mutate();
  const after = snapshotNow();
  if (sameSnapshot(before, after)) {
    d.render({ boardPatched: opts.boardPatched });
    return false;
  }
  history.record({ label, snapshot: before, focusId: opts.focusId });
  if (opts.version) void pushVersion(before.activeId, opts.version.reason, before.items, opts.version.note);
  const save = activeSave();
  if (save) save.items = after.items;
  editedSinceSave = true;
  opts.beforeRender?.();
  d.render({ boardPatched: opts.boardPatched });
  if (opts.saveNow) void d.saveNow();
  else d.save();
  if (!opts.quiet) d.toast(label, "undo");
  return true;
}

function step(dir: "undo" | "redo") {
  const d = need();
  const entry = dir === "undo" ? history.undo(snapshotNow()) : history.redo(snapshotNow());
  if (!entry) return;
  d.cancelDrag();
  applySnapshot(entry.snapshot);
  editedSinceSave = true;
  d.render();
  d.save();
  d.onApplied?.(entry, dir);
  d.toast(dir === "undo" ? `已復原：${entry.label}` : `已重做：${entry.label}`, dir === "undo" ? "redo" : "undo");
}

export function undoRanking() {
  step("undo");
}

export function redoRanking() {
  step("redo");
}

export function canUndoRanking(): boolean {
  return history.canUndo;
}

/** Forget every undo step: the ranking was replaced from outside (config reload, import, save deleted). */
export function clearRankingHistory() {
  history.clear();
}

/** True once per ranking change; main.ts asks after each successful write. */
export function takeRankingEdited(): boolean {
  const was = editedSinceSave;
  editedSinceSave = false;
  return was;
}

/* ---------- Saves ---------- */

export function switchSave(id: string): boolean {
  const target = state.rankingSaves.find((s) => s.id === id);
  if (!target || id === state.activeRankingSave) return false;
  return editRanking(`已切換到「${target.name}」`, () => applySnapshot({ activeId: id, items: target.items }), {
    version: { reason: "switch", note: target.name },
    saveNow: true,
  });
}

/** `＋ 新增存檔`: a copy of the current ranking, switched to. Returns the new id, or null at the limit. */
export function addSave(): string | null {
  if (state.rankingSaves.length >= MAX_RANKING_SAVES) {
    need().toast(`最多 ${MAX_RANKING_SAVES} 份存檔`, null);
    return null;
  }
  const save: RankingSave = { id: newSaveId(), name: nextSaveName(state.rankingSaves), items: captureWorking() };
  state.rankingSaves.push(save);
  editRanking(`已新增「${save.name}」`, () => applySnapshot({ activeId: save.id, items: save.items }), { saveNow: true });
  return save.id;
}

/** Inline rename; blank keeps the old name. Not an undo step (names are not part of a ranking). */
export function renameSave(id: string, raw: string): boolean {
  const save = state.rankingSaves.find((s) => s.id === id);
  const name = Array.from(raw.trim()).slice(0, MAX_RANKING_SAVE_NAME).join("");
  if (!save || !name || name === save.name) return false;
  save.name = name;
  need().render();
  void need().saveNow();
  return true;
}

/**
 * Delete a save and its version history (the caller asks first). The active
 * one hands over to the first remaining save. Clears undo: its steps may
 * point at the deleted save.
 */
export async function deleteSave(id: string): Promise<boolean> {
  const d = need();
  if (state.rankingSaves.length < 2) return false;
  const save = state.rankingSaves.find((s) => s.id === id);
  if (!save) return false;
  d.cancelDrag();
  const wasActive = id === state.activeRankingSave;
  state.rankingSaves = state.rankingSaves.filter((s) => s.id !== id);
  if (wasActive) {
    const next = state.rankingSaves[0];
    // Load the next save directly: capturing into the deleted one would be wasted.
    state.activeRankingSave = next.id;
    const restored = restoreSave(next.items, state.profileList);
    state.profileList = restored.list;
    replaceWeights(eloMap, restored.elo);
    replaceWeights(pkComparisonsMap, restored.matches);
  }
  history.clear();
  d.render();
  // Not on disk (saveNow logged why): the save is back after a restart, so keep its versions.
  if (!(await d.saveNow())) return true;
  try {
    await invoke("delete_ranking_versions", { saveId: id });
  } catch (err) {
    addLog("err", "刪除版本紀錄失敗", String(err));
  }
  d.toast(`已刪除「${save.name}」`, null);
  addLog("act", "已刪除排序存檔", `「${save.name}」`);
  return true;
}

/**
 * Restore one version of the active save. Order matters: a drag in progress is
 * dropped and a pending autosave lands first, so the "before" version and the
 * undo step both hold what was on screen; then the version loads into the
 * working ranking and is written like any edit. The config file is never
 * replaced (no `restore_config_backup`).
 */
export async function restoreVersion(versionId: string, stamp: string): Promise<boolean> {
  const d = need();
  const saveId = state.activeRankingSave;
  d.cancelDrag();
  await d.flush();
  let raw: unknown;
  try {
    raw = await invoke<ProfileItemConfig[]>("read_ranking_version", { saveId, versionId });
  } catch (err) {
    addLog("err", "讀取版本失敗", String(err));
    d.toast("讀不到這個版本", null);
    return false;
  }
  // The user may have switched saves while the file was read.
  if (state.activeRankingSave !== saveId) return false;
  const items = normalizeItems(raw);
  if (sameItems(items, captureWorking())) {
    d.toast("目前就是這個版本", null);
    return false;
  }
  return editRanking(`已還原到 ${versionWhen(stamp)} 的版本`, () => applySnapshot({ activeId: saveId, items }), {
    version: { reason: "restore" },
    saveNow: true,
  });
}

/* ---------- Load ---------- */

/**
 * A config from before autosave kept the active save's last manual save in
 * `items`, which may differ from the working ranking. Keep it as a version so
 * nothing is lost, then let the working ranking become the save.
 */
export function adoptLoadedSaves() {
  const save = activeSave();
  if (!save) return;
  const working = captureWorking();
  if (save.items.length > 0 && !sameItems(save.items, working)) {
    void pushVersion(save.id, "migrate", save.items);
  }
  save.items = working;
}

let launchSnapshotTaken = false;

/** One version per app launch, skipped by the backend when nothing changed since the last one. */
export function snapshotOnLaunch() {
  if (launchSnapshotTaken) return;
  launchSnapshotTaken = true;
  void pushVersion(state.activeRankingSave, "open", captureWorking());
}
