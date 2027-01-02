import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { BUILTIN_CHAMPIONS } from "./champions";
import {
  applyModeScopeToUI,
  initAutomationPage,
  keepMinimizedFromConfig,
  modeScopeFromUI,
  modeSettingsPair,
  refreshAutomationPage,
  splitValueLines,
} from "./automationPage";
import { choiceDialog } from "./dialogs";
import { classifySaveError, type SaveResult } from "./saveResult";
import { clampUiScalePercent, isTextEntry, stepUiScalePercent, UI_SCALE_DEFAULT } from "./uiScale";
import type { AssistPayload } from "./assist";
import { normalizeSaves } from "./rankingSaves";
import {
  adoptLoadedSaves,
  clearRankingHistory,
  initRankingStore,
  redoRanking,
  savesForConfig,
  snapshotNow,
  snapshotOnLaunch,
  takeRankingEdited,
  undoRanking,
} from "./rankingStore";
import { eloMap, pkComparisonsMap, replaceWeights } from "./rankingWeights";
import { initSaveMenu, refreshSaveMenu } from "./saveMenu";
import { initSortView, onRankingStep, openSort, renderSortView, resetSortProgress } from "./sortView";
import { showSavedToast, showToast } from "./toast";
import { isEditableTarget, sameSnapshot, undoShortcut } from "./undoHistory";
import { initUpdaterUi } from "./updaterUi";
import { initSettingsData, onSettingsShown } from "./settingsData";
import { startDailyBackups } from "./backup";
import { applyHideClientConfig, hideClientFromUI, initClientPanel } from "./clientPanel";
import {
  applyAssistPayload, effectiveSecondarySpell, handleChampSelectLiveUI, initOverview, lastChampSelectData,
  overviewMyChampId, renderOverviewColumns, resetOverviewMiniCards, setChampUiState,
} from "./overview";
import { noteGamePhase, OFFLINE_LABEL } from "./overviewPanel";
import { state } from "./state";
import { initConfigTransfer } from "./configTransfer";
import { currentAccent, initTheme, onThemeChange, setAccent, setThemePref, themePref, toggleTheme } from "./theme";
import { cancelDrag, initHeroPage, refreshBoardNumbers, renderTiers } from "./heroPage";
import { fillTradeOptions, initTradeSim, renderTradeSim } from "./tradeSim";
import { escapeHtml, reloadIcons, thumb } from "./html";
import { filterInviteFriends, mergeSelection, renderInvitePicker, type FriendDirectory } from "./invitePicker";
import { addLog, initLogHistory, initLogFilter } from "./logs";
import { isImeKey } from "./keyboard";
import { pollIntervalMs } from "./polling";
import { initMatchHistory, refreshChampionStats } from "./matchHistory";
import {
  activeChkValues,
  activeSegValue,
  checkboxValue,
  formatClock,
  initFormControls,
  initSaveFeedback,
  numberValue,
  parseClock,
  queueSaveFeedback,
  setCheckbox,
  setSegValue,
  setStepperValue,
  stepperValue,
  takeSaveFeedback,
} from "./formControls";
import {
  normalizeModeScope,
  rowModes,
  REJECT_TIER_VALUES,
  rejectTiersToValue,
  richerProfile,
} from "./modeSettings";
import {
  createDefaultRoster,
  ensureAllBuiltinChampions,
  FLAGS,
  TIER_NAMES,
} from "./tiers";
import { mountOverview } from "./overviewLayout";
import { PHASE_LABELS, queueModeLabel } from "./queues";
import { showDesktopNotification } from "./alerts";
import {
  DEFAULT_SECONDARY_SPELL_ID,
  EXTRA_SECONDARY_SPELL_IDS,
  isSupportedSecondarySpell,
  MAIN_SECONDARY_SPELL_IDS,
  resolveSpellPair,
  spellIconHtml,
  spellName,
} from "./spells";
import type {
  ActiveAccount,
  AppConfig,
  ChampionItem,
  ChampSelectUiState,
  ConnectionStatus,
  LcuEvent,
  ModeSettings,
  ProfileItemConfig,
  TierChampion,
} from "./types";

// The overview's sections first: everything below looks them up by id.
mountOverview();

function primarySpellKeyFromUI(): string {
  return (activeSegValue("cfgPrimarySpellKey") || "D").toUpperCase() === "F" ? "F" : "D";
}

document.addEventListener(
  "error",
  (e) => {
    const t = e.target;
    if (t instanceof HTMLImageElement && t.dataset.n) {
      const s = document.createElement("span");
      s.className = t.className ? `${t.className} ph` : "ph";
      if (t.title) s.title = t.title;
      s.textContent = t.dataset.n[0];
      t.replaceWith(s);
    }
  },
  true
);

/* ---------- Window controls ---------- */
const MAXIMIZE_ICON =
  '<svg viewBox="0 0 12 12" stroke="currentColor"><rect x="1.5" y="1.5" width="9" height="9" fill="none"/></svg>';
const RESTORE_ICON =
  '<svg viewBox="0 0 12 12" stroke="currentColor" fill="none"><rect x="1.5" y="4" width="6.5" height="6.5"/><path d="M4 4V1.5h6.5V8H8"/></svg>';

/** Swap the maximize button between the maximize and restore glyphs. */
function renderMaximizeButton(maximized: boolean) {
  const btn = document.getElementById("btnMaximize");
  if (!btn) return;
  btn.title = maximized ? "還原" : "最大化";
  btn.innerHTML = maximized ? RESTORE_ICON : MAXIMIZE_ICON;
}
/** Minimizing and closing both destroy this page (it retreats to the tray): land every edit first. */
function leavePage(command: "minimize_window" | "close_window") {
  void settleSaves().finally(() => invoke(command).catch(console.error));
}
document.getElementById("btnMinimize")?.addEventListener("click", () => leavePage("minimize_window"));
document.getElementById("btnMaximize")?.addEventListener("click", () => {
  invoke<boolean>("toggle_maximize_window").then(renderMaximizeButton).catch(console.error);
});
// Snapping / Win+Up / double-click maximize without going through the button.
listen<boolean>("window-maximized", (e) => renderMaximizeButton(e.payload)).catch(console.error);
document.getElementById("btnClose")?.addEventListener("click", () => leavePage("close_window"));
document.getElementById("btnDevStartTest")?.addEventListener("click", () => {
  invoke("dev_start_custom_test")
    .then(() => addLog("sys", "已啟動自訂大亂鬥選角測試", "1 人自訂房已進入選角"))
    .catch((err) => addLog("err", "啟動自訂測試失敗", String(err)));
});
document.getElementById("btnDevQuitTest")?.addEventListener("click", () => {
  invoke("dev_quit_champ_select")
    .then(() => addLog("sys", "已退出自訂房選角", "已安全退回自訂大廳（不啟動遊戲）"))
    .catch((err) => addLog("err", "退出選角失敗", String(err)));
});

/* ---------- Navigation ---------- */
function go(p: string) {
  const wasOverview = overviewShown();
  document.querySelectorAll(".page").forEach((s) => s.classList.toggle("on", s.id === "p-" + p));
  document.querySelectorAll(".nav").forEach((n) => n.classList.toggle("on", (n as HTMLElement).dataset.go === p));
  if (p === "settings") onSettingsShown();
  if ((p === "overview") !== wasOverview) schedulePoll(p === "overview");
  // Tiers and thresholds may have changed on the other pages since the last champ select event.
  if (p === "overview" && !wasOverview) renderOverviewColumns();
  const c = document.querySelector(".content");
  if (c) c.scrollTop = 0;
}
document.addEventListener("click", (e) => {
  const g = (e.target as HTMLElement).closest("[data-go]") as HTMLElement | null;
  if (!g?.dataset.go) return;
  go(g.dataset.go);
  if (g.dataset.go === "game") {
    enterAutomation();
    void askUpgradeChoices();
  }
});

/* ---------- Generic Controls ---------- */
initFormControls(debouncedSaveConfig, saveConfigImmediate);
initSaveFeedback();

/* ---------- Automation Page ---------- */
const enterAutomation = initAutomationPage(() => {
  const groups = activeChkValues("cfgInviteGroups").length;
  const people = activeChkValues("cfgInviteFriends").length;
  const savedHidden = (saved: string[], shown: string[]) => saved.filter((v) => !shown.includes(v)).length;
  return {
    acceptDelay: stepperValue("cfgAcceptDelay", 2),
    acceptNotify: activeSegValue("cfgAcceptNotify") || "sound",
    inviteGroups: groups + savedHidden(savedInviteGroups, shownInviteGroups),
    invitePeople: people + savedHidden(savedInvitePuuids, shownInvitePuuids),
    primaryKey: primarySpellKeyFromUI(),
    secondaryName: spellName(currentDefaultSecondarySpell()),
    cardStrategy: activeSegValue("cardStrategy") || "highest_score",
    cardAuto: activeSegValue("cardExec") === "auto",
    benchDiff: stepperValue("cfgBenchDiff", 10),
    benchAuto: activeSegValue("benchExec") === "auto",
    tradeDiff: stepperValue("thAccept", 10),
    friendPolicy: activeSegValue("friendTradePolicy") || "manual",
    chatCount: chatMessages.length,
    ffSeconds: stepperValue("cfgFfTime", 480),
    ffKillGate: ffKillThresholdFromUI(),
    queueSolo: checkboxValue("cfgAutoQueueSolo", false),
  };
}, debouncedSaveConfig);

// Every switch on the page saves; steppers and segmented buttons save through initFormControls.
document.getElementById("p-game")?.addEventListener("change", (e) => {
  const t = e.target as HTMLElement;
  if (t instanceof HTMLInputElement && t.id === "cfgKeepMinimized") {
    loadedMinimizeFlags = { accept: t.checked, champSelect: t.checked };
  }
  if (t instanceof HTMLInputElement && t.type === "checkbox" && t.id !== "cfgMasterEnabled") debouncedSaveConfig();
});
// The reminder plays the backend's native sound; this is the same call.
document.getElementById("btnFfPreview")?.addEventListener("click", () => {
  invoke("play_alert_sound").catch((err) => addLog("err", "試聽失敗", String(err)));
});

/** Kills behind before the reminder rings; 0 when the gate is off. */
function ffKillThresholdFromUI(): number {
  return checkboxValue("cfgFfKillGate", false) ? stepperValue("cfgFfKillDiff", 5) : 0;
}

/**
 * ARAM and Mayhem values that differ in an upgraded file stay as they were
 * (each mode reads its own) until the user picks one set here. Meanwhile the
 * page edits the ARAM set and leaves the Mayhem set untouched.
 */
let modeValuesSplit = false;
let storedFfTimeMayhem = "08:00";
let upgradeAskedOnEntry = false;

async function askUpgradeChoices() {
  if (upgradeAskedOnEntry) return;
  upgradeAskedOnEntry = true;
  try {
    if (modeValuesSplit) {
      const lines = splitValueLines(
        readModeSettingsFromUI(),
        state.modeSettings.mayhem,
        formatClock(stepperValue("cfgFfTime", 480)),
        storedFfTimeMayhem,
        spellName,
      );
      const pick = await choiceDialog("ARAM 與 Mayhem 的設定不同", lines.join("\n"), [
        { label: "稍後", value: "later" },
        { label: "沿用 Mayhem", value: "mayhem" },
        { label: "沿用 ARAM", value: "aram" },
      ]);
      if (pick === "aram" || pick === "mayhem") {
        const kept = pick === "aram" ? readModeSettingsFromUI() : { ...state.modeSettings.mayhem };
        const ff = pick === "aram" ? formatClock(stepperValue("cfgFfTime", 480)) : storedFfTimeMayhem;
        modeValuesSplit = false;
        state.modeSettings = { aram: { ...kept }, mayhem: { ...kept } };
        writeModeSettingsToUI(kept);
        setStepperValue("cfgFfTime", parseClock(ff) ?? 480);
        if (await saveConfigImmediate()) addLog("act", "已統一 ARAM 與 Mayhem 設定", `沿用 ${pick === "aram" ? "ARAM" : "Mayhem"}`);
      }
    }
  } finally {
    // Ask again the next time the page is opened, until the values are settled.
    // Legacy per-feature modes need no prompt: the backend folds them into the
    // mode row on load (`modes::unify_mode_scope`).
    setTimeout(() => { upgradeAskedOnEntry = false; }, 0);
  }
}

function readModeSettingsFromUI(): ModeSettings {
  const reject = activeSegValue("rejTier");
  return {
    auto_card_select: checkboxValue("cfgAutoCard", true),
    card_select_delay_sec: stepperValue("cfgCardDelay", 2.5),
    card_select_strategy: activeSegValue("cardStrategy") || "highest_score",
    auto_card_execute: activeSegValue("cardExec") === "auto",
    auto_bench_swap: checkboxValue("cfgAutoBench", true),
    auto_bench_execute: activeSegValue("benchExec") === "auto",
    bench_diff_threshold: stepperValue("cfgBenchDiff", 10),
    lock_stop_bench: checkboxValue("cfgLockStopBench", true),
    stop_bench_remaining_sec: stepperValue("cfgStopBenchRemaining", 5),
    auto_trade: checkboxValue("cfgAutoTrade", true),
    trade_accept_diff: stepperValue("thAccept", 10),
    trade_reject_tiers: REJECT_TIER_VALUES[reject] ?? ["本命"],
    friend_trade_policy: activeSegValue("friendTradePolicy") || "manual",
    default_secondary_spell: currentDefaultSecondarySpell(),
  };
}

function writeModeSettingsToUI(s: ModeSettings) {
  setCheckbox("cfgAutoCard", s.auto_card_select);
  setStepperValue("cfgCardDelay", s.card_select_delay_sec);
  setSegValue("cardStrategy", s.card_select_strategy);
  setSegValue("cardExec", s.auto_card_execute ? "auto" : "suggest");
  setCheckbox("cfgAutoBench", s.auto_bench_swap);
  setSegValue("benchExec", s.auto_bench_execute ? "auto" : "suggest");
  setStepperValue("cfgBenchDiff", s.bench_diff_threshold);
  setCheckbox("cfgLockStopBench", s.lock_stop_bench);
  setStepperValue("cfgStopBenchRemaining", s.stop_bench_remaining_sec);
  setCheckbox("cfgAutoTrade", s.auto_trade);
  setStepperValue("thAccept", s.trade_accept_diff);
  setSegValue("rejTier", rejectTiersToValue(s.trade_reject_tiers));
  setSegValue("friendTradePolicy", s.friend_trade_policy || "manual");
  renderDefaultSpellPicker();
  fillTradeOptions();
  renderTradeSim();
  refreshAutomationPage();
}

/* ---------- Summoner Spell Pickers ---------- */
let defaultSpellTrayOpen = false;

function currentDefaultSecondarySpell(): number {
  const id = state.modeSettings.aram.default_secondary_spell;
  return isSupportedSecondarySpell(id) ? id : DEFAULT_SECONDARY_SPELL_ID;
}

function spellButtonHtml(id: number, selected: boolean, extraAttrs = ""): string {
  return `<button class="spell-btn${selected ? " on" : ""}" ${extraAttrs} title="${escapeHtml(
    spellName(id)
  )}">${spellIconHtml(id)}<span>${escapeHtml(spellName(id))}</span></button>`;
}

/** Settings card picker: Ghost + Snowball always visible, the rest in「其他」. */
function renderDefaultSpellPicker() {
  const el = document.getElementById("cfgDefaultSpellPicker");
  if (!el) return;
  const current = currentDefaultSecondarySpell();
  const extraSelected = EXTRA_SECONDARY_SPELL_IDS.includes(current) ? current : null;
  const thirdButton =
    extraSelected != null
      ? spellButtonHtml(
          extraSelected,
          true,
          `data-toggle-default-spell-tray="1" aria-expanded="${defaultSpellTrayOpen}"`
        )
      : `<button class="spell-btn" data-toggle-default-spell-tray="1" aria-expanded="${defaultSpellTrayOpen}" title="其他召喚師技能">⋯ 其他</button>`;
  const tray = EXTRA_SECONDARY_SPELL_IDS.map((id) =>
    spellButtonHtml(id, current === id, `data-pick-default-spell="${id}"`)
  ).join("");

  el.innerHTML =
    MAIN_SECONDARY_SPELL_IDS.map((id) =>
      spellButtonHtml(id, current === id, `data-pick-default-spell="${id}"`)
    ).join("") +
    thirdButton +
    `<div class="spell-tray${defaultSpellTrayOpen ? " open" : ""}">${tray}</div>`;
}

/** Count line, expandable list of remembered champions, and the clear-all button state. */
function renderSpellOverrideCount() {
  const el = document.getElementById("spellOverrideCountText");
  if (!el) return;
  const remembered = state.profileList
    .filter((c) => isSupportedSecondarySpell(c.secSpell))
    .sort((a, b) => a.n.localeCompare(b.n, "zh-Hant"));
  el.textContent = `${remembered.length} 位`;
  const reset = document.getElementById("btnResetSpellOverrides") as HTMLButtonElement | null;
  const listEl = document.getElementById("spellMemList");
  if (reset) reset.disabled = remembered.length === 0;
  if (!listEl) return;
  listEl.innerHTML = remembered
    .map(
      (c) => `<div class="spell-mem-row">${thumb(c.id, c.n)}<span class="nm">${escapeHtml(c.n)}</span>${spellIconHtml(
        c.secSpell!
      )}<span class="sp">${escapeHtml(spellName(c.secSpell!))}</span><button class="btn mini" data-forget-spell="${
        c.id
      }" title="刪除這筆，改回預設副技能">刪除</button></div>`
    )
    .join("");
}

document.getElementById("spellMemList")?.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest("[data-forget-spell]") as HTMLElement | null;
  if (!btn) return;
  const champ = state.profileList.find((c) => c.id === Number(btn.dataset.forgetSpell));
  if (!champ || champ.secSpell == null) return;
  const was = spellName(champ.secSpell);
  champ.secSpell = undefined;
  renderSpellOverrideCount();
  renderOverviewColumns();
  debouncedSaveConfig();
  addLog("act", "已刪除英雄副技能記憶", `${champ.n} 原本記住 ${was}，改回預設副技能`);
});

document.getElementById("cfgDefaultSpellPicker")?.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  if (target.closest("[data-toggle-default-spell-tray]")) {
    defaultSpellTrayOpen = !defaultSpellTrayOpen;
    renderDefaultSpellPicker();
    return;
  }
  const pick = target.closest("[data-pick-default-spell]") as HTMLElement | null;
  if (!pick) return;
  const id = Number(pick.dataset.pickDefaultSpell);
  if (!isSupportedSecondarySpell(id)) return;
  state.modeSettings.aram.default_secondary_spell = id;
  if (!modeValuesSplit) state.modeSettings.mayhem.default_secondary_spell = id;
  const changedMode = modeValuesSplit ? "aram" : state.liveMode;
  defaultSpellTrayOpen = false;
  renderDefaultSpellPicker();
  refreshAutomationPage();
  renderOverviewColumns();
  void (async () => {
    await saveConfigImmediate();
    // A champion with its own remembered spell keeps it; the default is not for it.
    const myChamp = state.profileList.find((c) => c.id === overviewMyChampId);
    if (effectiveSecondarySpell(myChamp) !== id) return;
    if (changedMode === state.liveMode && state.isLcuConnected && state.lastKnownPhase === "ChampSelect") {
      const [spell1Id, spell2Id] = resolveSpellPair(id, primarySpellKeyFromUI());
      const label = `D ${spellName(spell1Id)} ＋ F ${spellName(spell2Id)}（模式預設更新）`;
      await invoke("apply_summoner_spells", { spell1Id, spell2Id, label }).catch((err) =>
        addLog("err", "切換召喚師技能失敗", String(err))
      );
    }
  })();
});

document.addEventListener("click", (e) => {
  if (!defaultSpellTrayOpen) return;
  const picker = document.getElementById("cfgDefaultSpellPicker");
  if (picker && e.composedPath().includes(picker)) return;
  defaultSpellTrayOpen = false;
  renderDefaultSpellPicker();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && defaultSpellTrayOpen) {
    defaultSpellTrayOpen = false;
    renderDefaultSpellPicker();
  }
});

document.getElementById("cfgPrimarySpellKey")?.addEventListener("change", () => {
  renderOverviewColumns();
  void (async () => {
    await saveConfigImmediate();
    if (state.isLcuConnected && state.lastKnownPhase === "ChampSelect") {
      const profile = state.profileList;
      const myChamp = overviewMyChampId > 0 ? profile.find((c) => c.id === overviewMyChampId) : undefined;
      const secId = effectiveSecondarySpell(myChamp);
      const [spell1Id, spell2Id] = resolveSpellPair(secId, primarySpellKeyFromUI());
      const label = `D ${spellName(spell1Id)} ＋ F ${spellName(spell2Id)}（主／副鍵位對調）`;
      await invoke("apply_summoner_spells", { spell1Id, spell2Id, label }).catch((err) =>
        addLog("err", "切換召喚師技能失敗", String(err))
      );
    }
  })();
});

document.getElementById("btnResetSpellOverrides")?.addEventListener("click", () => {
  const list = state.profileList;
  let cleared = 0;
  list.forEach((c) => {
    if (c.secSpell != null) {
      c.secSpell = undefined;
      cleared += 1;
    }
  });
  renderSpellOverrideCount();
  renderOverviewColumns();
  debouncedSaveConfig();
  addLog(
    "act",
    "已清除英雄專屬副技能記憶",
    `共清除 ${cleared} 位英雄的個別記憶，回歸共用預設副技能`
  );
});

/* ---------- Theme & Accent (src/theme.ts) ---------- */
initTheme();
function renderThemeControls() {
  setSegValue("cfgTheme", themePref());
  document.querySelectorAll<HTMLElement>("#accentPicker [data-accent]").forEach((b) => {
    const on = b.dataset.accent === currentAccent();
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
}
onThemeChange(renderThemeControls);
renderThemeControls();
document.getElementById("cfgTheme")?.addEventListener("change", () => setThemePref(activeSegValue("cfgTheme")));
document.getElementById("btnTheme")?.addEventListener("click", () => {
  toggleTheme();
  renderThemeControls();
  debouncedSaveConfig();
});
document.getElementById("accentPicker")?.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-accent]");
  if (!b) return;
  setAccent(b.dataset.accent);
  debouncedSaveConfig();
});

/* ---------- Display Scale ---------- */
/** Current dropdown value in percent (80–200), already snapped to the grid. */
function uiScalePercent(): number {
  return clampUiScalePercent(numberValue("cfgUiScale", UI_SCALE_DEFAULT));
}

/** Zoom the webview; the backend clamps the same way and does the actual set_zoom. */
function applyUiScale(percent: number) {
  const snapped = clampUiScalePercent(percent);
  const select = document.getElementById("cfgUiScale") as HTMLSelectElement | null;
  if (select) select.value = String(snapped);
  invoke("set_ui_scale", { scale: snapped / 100 }).catch((e) =>
    console.error("Failed to apply display scale:", e)
  );
}

/** Apply a new scale and save it (dropdown and shortcuts). */
function commitUiScale(percent: number) {
  applyUiScale(percent);
  debouncedSaveConfig();
}

document
  .getElementById("cfgUiScale")
  ?.addEventListener("change", () => commitUiScale(uiScalePercent()));

document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  if (isTextEntry(e.target as HTMLElement | null)) return;
  const current = uiScalePercent();
  let next: number;
  if (e.key === "=" || e.key === "+") next = stepUiScalePercent(current, 1);
  else if (e.key === "-" || e.key === "_") next = stepUiScalePercent(current, -1);
  else if (e.key === "0") next = UI_SCALE_DEFAULT;
  else return;
  // WebView2 zooms the page itself on Ctrl+= / Ctrl+-; the setting owns the zoom.
  e.preventDefault();
  commitUiScale(next);
});

/* ---------- Log Engine ---------- */
initLogFilter();
// The hero page no longer shows match stats (5034ff9), so a new record must
// not rebuild its 170+ chips: no stats hook here.
initMatchHistory();

/* ---------- Overview Tiles ---------- */
// Tiles were removed from the overview per user feedback (duplicated by the
// settings pages). The toggle settings themselves are unaffected.

/* ---------- Config Persistence Triggers ---------- */
const SAVE_ON_CHANGE_IDS = ["cfgCloseToTray", "cfgAutoStart", "cfgUpdatePrerelease", "cfgDailyBackup"];
SAVE_ON_CHANGE_IDS.forEach((id) => {
  document.getElementById(id)?.addEventListener("change", () => debouncedSaveConfig());
});
document.getElementById("cfgMasterEnabled")?.addEventListener("change", () => {
  void saveConfigImmediate();
});

// Memory on/off changes which secondary spell the overview shows.
document.getElementById("cfgRememberSpells")?.addEventListener("change", () => renderOverviewColumns());

/* ---------- Hero page: board, saves, 整理排序 (src/heroPage.ts, saveMenu.ts, sortView.ts) ---------- */
/** Everything that shows the ranking, repainted after each ranking change. */
function renderRanking(opts?: { boardPatched?: boolean }) {
  if (opts?.boardPatched) refreshBoardNumbers();
  else renderTiers();
  renderSortView();
  renderTradeSim();
  refreshSaveMenu();
}
initRankingStore({
  render: renderRanking,
  save: debouncedSaveConfig,
  saveNow: saveConfigImmediate,
  flush: flushPendingSave,
  cancelDrag,
  toast: (text, action) =>
    showToast(
      text,
      action === "undo" ? { label: "復原", run: undoRanking } : action === "redo" ? { label: "重做", run: redoRanking } : null
    ),
  onApplied: (entry) => onRankingStep(entry.focusId),
});
initHeroPage({ openSort, toast: (text) => showToast(text) });
initSaveMenu();
initSortView();
// The removed 階層內二選一 kept an unapplied vote draft here.
try {
  localStorage.removeItem("lolafk_pk_draft_v1");
} catch {
  // Storage disabled: nothing was stored either.
}
// Ctrl+Z / Ctrl+Shift+Z on the hero page; a focused text box keeps the browser's own undo.
document.addEventListener("keydown", (e) => {
  const dir = undoShortcut(e);
  if (!dir || isEditableTarget(e.target)) return;
  if (!document.getElementById("p-hero")?.classList.contains("on") || document.querySelector(".confirm-overlay")) return;
  e.preventDefault();
  if (dir === "undo") undoRanking();
  else redoRanking();
});

/* ---------- Trade Simulator (src/heroPage.ts) ---------- */
initTradeSim();

/* ---------- Chat Messages ---------- */
let chatMessages = ["謝啦！{new} 交給我", "感謝換角，這把順風～", "{old} 給你，{new} 我來 🙏"];
function renderChatMessages() {
  const container = document.getElementById("msgs");
  if (!container) return;
  container.innerHTML = chatMessages
    .map(
      (m, i) => `
    <div class="msg">
      <span>${escapeHtml(m).replace(/\{(old|new)\}/g, '<span class="var">{$1}</span>')}</span>
      <button data-del="${i}" title="刪除">✕</button>
    </div>`
    )
    .join("");

  refreshAutomationPage();
}
document.getElementById("msgs")?.addEventListener("click", (e) => {
  const d = (e.target as HTMLElement).closest("[data-del]") as HTMLElement | null;
  if (d) {
    chatMessages.splice(+d.dataset.del!, 1);
    renderChatMessages();
    debouncedSaveConfig();
  }
});
const addMessage = () => {
  const input = document.getElementById("msgIn") as HTMLInputElement;
  if (input?.value.trim()) {
    chatMessages.push(input.value.trim());
    input.value = "";
    renderChatMessages();
    debouncedSaveConfig();
  }
};
document.getElementById("msgAdd")?.addEventListener("click", addMessage);
document.getElementById("msgIn")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !isImeKey(e)) addMessage();
});

/* ---------- General Settings: JSON Export / Import (src/configTransfer.ts) ---------- */
initConfigTransfer({ collectConfig, applyConfigToUI, saveConfigImmediate });

/* ---------- Auto-Accept Invites: Friend Picker ---------- */
let inviteDirectory: FriendDirectory | null = null;
// Saved values come from the config; shown values from the last directory
// render (both empty before a load). mergeSelection keeps saved entries the
// picker cannot show, so a save never drops a hidden selection.
let savedInviteGroups: string[] = [];
let savedInvitePuuids: string[] = [];
let shownInviteGroups: string[] = [];
let shownInvitePuuids: string[] = [];

function setInviteStatus(text: string) {
  const el = document.getElementById("inviteStatus");
  if (el) el.textContent = text;
}

/** Load the friend directory from LCU and paint the chips; on failure keep the last good render. */
async function loadInviteDirectory() {
  try {
    const dir = await invoke<FriendDirectory>("get_friend_directory");
    inviteDirectory = dir;
    shownInviteGroups = dir.groups.map((g) => g.name);
    shownInvitePuuids = dir.friends.map((f) => f.puuid);
    renderInvitePicker(dir, savedInviteGroups, savedInvitePuuids);
    setInviteStatus("");
  } catch (e) {
    // The backend rejects with a message string when LoL is not connected.
    const msg = String(e);
    setInviteStatus(msg.includes("未連線") ? "LoL 用戶端未連線" : msg);
  }
}
document.getElementById("inviteReload")?.addEventListener("click", () => {
  void loadInviteDirectory();
});
// The sheet is where the list is used: fill it on open if no connect event did yet.
document.querySelector('[data-sheet="invites"]')?.addEventListener("click", () => {
  if (!inviteDirectory) void loadInviteDirectory();
});
document.getElementById("inviteSearch")?.addEventListener("input", (e) => {
  filterInviteFriends((e.target as HTMLInputElement).value);
});

/* ---------- Config Persistence (Debounced) ---------- */
function collectConfig(): AppConfig {
  // One set of values for both modes, unless an upgraded file still holds
  // two different sets the user has not chosen between (then Mayhem keeps its own).
  state.modeSettings.aram = readModeSettingsFromUI();
  if (!modeValuesSplit) state.modeSettings.mayhem = { ...state.modeSettings.aram };
  const ffTime = formatClock(stepperValue("cfgFfTime", 480));

  // One shared ranking: both modes are written from the same list.
  const serializedProfile: ProfileItemConfig[] = state.profileList.map((c) => ({
    id: c.id,
    name: c.n,
    tier: c.t,
    flag: c.f,
    elo: eloMap[c.id],
    matches: pkComparisonsMap[c.id],
    secondary_spell: c.secSpell,
  }));

  const scope = modeScopeFromUI();
  return {
    master_enabled: checkboxValue("cfgMasterEnabled", true),
    automation_paused: !checkboxValue("cfgMasterEnabled", true),
    accent_color: currentAccent(),
    theme: themePref(),
    ui_scale: uiScalePercent() / 100,
    auto_summoner_spells: checkboxValue("cfgAutoSpells", true),
    remember_champion_spells: checkboxValue("cfgRememberSpells", true),
    primary_spell_key: primarySpellKeyFromUI(),
    auto_accept: checkboxValue("cfgAutoAccept", true),
    accept_delay_sec: stepperValue("cfgAcceptDelay", 2),
    // Rust rewrites accept_modes from the auto-accept row on save.
    accept_modes: rowModes(scope, "auto_accept"),
    mode_scope: scope.mode_scope,
    feature_mode_overrides: scope.feature_mode_overrides,
    mode_model: loadedModeModel,
    accept_notify: activeSegValue("cfgAcceptNotify") || "sound",
    accept_minimize_client: loadedMinimizeFlags.accept,
    champ_select_minimize_client: loadedMinimizeFlags.champSelect,
    hide_client_window: hideClientFromUI(),
    auto_play_again: checkboxValue("cfgAutoPlayAgain", false),
    auto_start_queue: checkboxValue("cfgAutoStartQueue", false),
    auto_start_queue_solo: checkboxValue("cfgAutoQueueSolo", false),
    auto_honor_party: checkboxValue("cfgAutoHonorParty", false),
    auto_accept_invites: checkboxValue("cfgAutoAcceptInvites", false),
    invite_friend_groups: mergeSelection(savedInviteGroups, shownInviteGroups, activeChkValues("cfgInviteGroups")),
    invite_friend_puuids: mergeSelection(savedInvitePuuids, shownInvitePuuids, activeChkValues("cfgInviteFriends")),
    aram_settings: { ...state.modeSettings.aram },
    mayhem_settings: { ...state.modeSettings.mayhem },
    auto_chat_on_swap: checkboxValue("cfgAutoChat", true),
    chat_delay_sec: stepperValue("cfgChatDelay", 1),
    chat_messages: [...chatMessages],
    chat_on_accept_teammate: checkboxValue("cfgChatOnAccept", true),
    chat_on_teammate_accept_mine: checkboxValue("cfgChatOnMine", true),
    ff_reminder: checkboxValue("cfgAutoFf", false),
    ff_time_aram: ffTime,
    ff_time_mayhem: modeValuesSplit ? storedFfTimeMayhem : ffTime,
    ff_kill_diff_threshold: ffKillThresholdFromUI(),
    // The reminder is the sound now; older builds read this flag, so keep it on.
    ff_play_sound: true,
    // Folded into the reminder time by the backend on load.
    ff_lead_sec: 0,
    bench_retry_interval_ms: stepperValue("cfgBenchRetryInterval", 80),
    manual_snipe_interval_ms: stepperValue("cfgManualSnipeMs", 120),
    client_close_action: activeSegValue("cfgClientCloseAction") || "wait",
    close_to_tray: checkboxValue("cfgCloseToTray", true),
    auto_start: checkboxValue("cfgAutoStart", false),
    update_prerelease: checkboxValue("cfgUpdatePrerelease", false),
    daily_backup: checkboxValue("cfgDailyBackup", true),
    aram_profile: serializedProfile,
    mayhem_profile: serializedProfile,
    // The active save carries the working ranking (autosave); the others what they showed when left.
    ranking_saves: savesForConfig(),
    active_ranking_save: state.activeRankingSave,
  };
}

/** Values the page no longer shows, written back as loaded. */
let loadedModeModel = 0;
let loadedMinimizeFlags = { accept: false, champSelect: false };

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saveQueue = Promise.resolve();
/** Last save error shown in the log, so a failing debounce loop logs once, not every 350ms. */
let lastSaveError: string | null = null;
/**
 * "saved": on disk. "memory-only": the backend runs on it but the file write
 * failed. "refused": like memory-only, but the unreadable-config guard refuses
 * every save until a restart loads the file (or the file is gone).
 * (An IPC failure before the command runs is also reported as memory-only.)
 */
async function saveConfigReport(): Promise<SaveResult> {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const userCaused = takeSaveFeedback();
  const written: { config?: AppConfig } = {};
  try {
    // Collected when its turn in the queue comes, not when queued: a write that
    // waited behind another (or behind a config reload) never carries older state.
    const save = saveQueue.then(() => {
      written.config = collectConfig();
      return invoke<void>("save_app_config", { newConfig: written.config });
    });
    saveQueue = save.catch(() => {});
    await save;
    // The chip containers only show the loaded directory; keep the merged
    // values (hidden saved entries included) as the base for the next save.
    savedInviteGroups = written.config?.invite_friend_groups ?? [];
    savedInvitePuuids = written.config?.invite_friend_puuids ?? [];
    if (lastSaveError) addLog("sys", "設定已恢復正常寫入", "");
    lastSaveError = null;
    // Both the settings pages and ranking edits confirm in the shared toast.
    if (takeRankingEdited() || userCaused) showSavedToast();
    return "saved";
  } catch (e) {
    console.error("Failed to save config:", e);
    const { result, message } = classifySaveError(e);
    if (result === "refused") setCheckbox("cfgMasterEnabled", false);
    if (message !== lastSaveError) addLog("err", "設定寫入失敗", message);
    lastSaveError = message;
    return result;
  }
}

/** Persist the visible settings; resolves `false` (and logs once) when not on disk. */
async function saveConfigImmediate(): Promise<boolean> {
  return (await saveConfigReport()) === "saved";
}
/** Write a debounced edit now instead of in up to 350 ms; no-op when none waits. */
async function flushPendingSave() {
  if (saveTimer === undefined) return;
  await saveConfigImmediate();
}
/** Write a pending debounced edit and wait until every queued write is on disk (or failed). */
async function settleSaves() {
  await flushPendingSave();
  await saveQueue;
}
function debouncedSaveConfig() {
  queueSaveFeedback();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void saveConfigImmediate();
  }, 350);
}

/* ---------- LCU Backend Integration ---------- */

async function initLcuBackend() {
  // 1. Register real-time listeners FIRST so we never miss an event during startup
  // The backend logs connects, drops and reconnects itself (`lcu-log`).
  await listen<ConnectionStatus>("lcu-status", (event) => {
    state.isLcuConnected = event.payload.connected;
    updateConnectionUI(event.payload.connected);
    if (event.payload.connected && event.payload.resync) {
      // Same client, its event stream came back: only the phase may be stale.
      void syncLivePhaseAndSession(true);
    } else if (event.payload.connected) {
      void loadChampionsFromLcu();
      void loadInviteDirectory();
      void syncLivePhaseAndSession(true);
    } else {
      state.lastKnownPhase = "";
      clearOverviewSteps();
      resetOverviewMiniCards();
    }
  });

  await listen<string>("lcu-ff-alert", (event) => {
    if (!checkboxValue("cfgAutoFf", false)) return;
    addLog("act", "投降提醒", event.payload);
  });

  await listen<LcuEvent>("lcu-event", (event) => {
    handleLcuEvent(event.payload);
  });

  // Backend-owned champ select verdicts (bench / trade / manual hold).
  await listen<ChampSelectUiState>("lcu-champ-select-state", (event) => {
    setChampUiState(event.payload);
    if (lastChampSelectData) renderOverviewColumns();
  });

  // Suggestion-only assists: the backend never acts on its own, the overview offers the click.
  await listen<AssistPayload>("lcu-assist", (event) => {
    applyAssistPayload(event.payload);
    renderOverviewColumns();
  });

  await listen("lcu-ready-accepted", () => {
    notifyAccept();
  });

  // The backend re-downloaded the icons after a game patch: show the new ones.
  await listen("icons-updated", () => {
    reloadIcons(document);
    renderTiers();
  });

  // The backend replaced the config (tray toggle, remembered spell, backup restore).
  // A debounced edit still waiting would only write the reloaded state again: drop its timer.
  await listen<AppConfig>("config-updated", (event) => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    cancelDrag();
    applyConfigToUI(event.payload);
  });

  // Settings belong to the computer: an account switch only changes the name pill.
  await listen<ActiveAccount>("account-changed", (event) => updateAccountPill(event.payload));

  // 2. Load saved config
  try {
    const account = await invoke<ActiveAccount | null>("get_active_account");
    updateAccountPill(account);
  } catch {
    // Backend may predate the command; the badge simply stays hidden.
  }
  try {
    const config: AppConfig = await invoke("get_app_config");
    if (config) {
      applyConfigToUI(config);
      // One version of the ranking per launch (skipped when nothing changed since the last one).
      snapshotOnLaunch();
      // Both modes share one ranking, so one short list means the roster still needs seeding.
      const aramLen = Array.isArray(config.aram_profile) ? config.aram_profile.length : 0;
      const mayhemLen = Array.isArray(config.mayhem_profile) ? config.mayhem_profile.length : 0;
      if (Math.max(aramLen, mayhemLen) < BUILTIN_CHAMPIONS.length) {
        debouncedSaveConfig();
      }
    }
  } catch (err) {
    console.warn("Could not load app config, using defaults:", err);
  }
  startDailyBackups();

  // 3. Check initial connection & sync live state
  await pollLiveOverviewStatus(true);

  // 4. Periodic sync so the lobby's queue and phase stay current: fast on the overview, slow elsewhere.
  schedulePoll();
  document.addEventListener("visibilitychange", () => schedulePoll(!document.hidden && overviewShown()));
}

let overviewPollPending = false;
let pollTimer: ReturnType<typeof setTimeout> | undefined;

function overviewShown(): boolean {
  return document.getElementById("p-overview")?.classList.contains("on") ?? false;
}

/** Re-arms the status check at the pace the current page needs; `now` checks first (back on the overview). */
function schedulePoll(now = false) {
  clearTimeout(pollTimer);
  if (now) void pollLiveOverviewStatus(false);
  pollTimer = setTimeout(() => {
    void pollLiveOverviewStatus(false).finally(() => schedulePoll());
  }, pollIntervalMs(overviewShown(), document.hidden));
}

async function pollLiveOverviewStatus(initial: boolean) {
  if (overviewPollPending) return;
  overviewPollPending = true;
  try {
    const status: ConnectionStatus = await invoke("get_connection_status");
    const changedConn = status.connected !== state.isLcuConnected;
    state.isLcuConnected = status.connected;
    updateConnectionUI(status.connected);
    if (status.connected) {
      const fresh = initial || changedConn;
      if (fresh) {
        void loadChampionsFromLcu();
        void loadInviteDirectory();
      }
      // Champ select sessions arrive as lcu-event pushes; the periodic tick only
      // keeps the phase and queue label current (a lobby queue change has no event).
      await syncLivePhaseAndSession(fresh);
    } else if (changedConn) {
      state.lastKnownPhase = "";
      clearOverviewSteps();
      resetOverviewMiniCards();
    }
  } catch (err) {
    console.error("Failed to query LCU connection status:", err);
  } finally {
    overviewPollPending = false;
  }
}

function applyConfigToUI(cfg: AppConfig) {
  const rankingBefore = snapshotNow();
  const savesBefore = state.rankingSaves.map((s) => s.id).join(",");
  setAccent(cfg.accent_color);
  setThemePref(cfg.theme);
  renderThemeControls();
  applyUiScale((cfg.ui_scale ?? 1) * 100);

  setCheckbox("cfgMasterEnabled", cfg.master_enabled ?? true);
  setCheckbox("cfgAutoSpells", cfg.auto_summoner_spells ?? true);
  setCheckbox("cfgRememberSpells", cfg.remember_champion_spells ?? true);
  setSegValue("cfgPrimarySpellKey", (cfg.primary_spell_key || "D").toUpperCase() === "F" ? "F" : "D");
  setCheckbox("cfgAutoAccept", cfg.auto_accept ?? true);
  setStepperValue("cfgAcceptDelay", cfg.accept_delay_sec ?? 2);
  loadedModeModel = typeof cfg.mode_model === "number" ? cfg.mode_model : 0;
  applyModeScopeToUI(normalizeModeScope(cfg));
  setSegValue("cfgAcceptNotify", cfg.accept_notify || "sound");
  setCheckbox("cfgKeepMinimized", keepMinimizedFromConfig(cfg.accept_minimize_client, cfg.champ_select_minimize_client));
  loadedMinimizeFlags = {
    accept: cfg.accept_minimize_client ?? false,
    champSelect: cfg.champ_select_minimize_client ?? false,
  };
  applyHideClientConfig(cfg.hide_client_window);
  setCheckbox("cfgAutoPlayAgain", cfg.auto_play_again ?? false);
  setCheckbox("cfgAutoStartQueue", cfg.auto_start_queue ?? false);
  setCheckbox("cfgAutoQueueSolo", cfg.auto_start_queue_solo ?? false);
  setCheckbox("cfgAutoHonorParty", cfg.auto_honor_party ?? false);
  setCheckbox("cfgAutoAcceptInvites", cfg.auto_accept_invites ?? false);
  savedInviteGroups = Array.isArray(cfg.invite_friend_groups) ? cfg.invite_friend_groups : [];
  savedInvitePuuids = Array.isArray(cfg.invite_friend_puuids) ? cfg.invite_friend_puuids : [];
  // Chips exist only once a directory was loaded; re-tick them to the new lists.
  if (inviteDirectory) renderInvitePicker(inviteDirectory, savedInviteGroups, savedInvitePuuids);

  state.modeSettings = modeSettingsPair(cfg.aram_settings, cfg.mayhem_settings);
  const ffAram = cfg.ff_time_aram || cfg.ff_time_mayhem || "08:00";
  storedFfTimeMayhem = cfg.ff_time_mayhem || ffAram;
  modeValuesSplit = splitValueLines(state.modeSettings.aram, state.modeSettings.mayhem, ffAram, storedFfTimeMayhem).length > 0;
  writeModeSettingsToUI(state.modeSettings.aram);

  setCheckbox("cfgAutoChat", cfg.auto_chat_on_swap ?? true);
  setStepperValue("cfgChatDelay", cfg.chat_delay_sec ?? 1);
  if (Array.isArray(cfg.chat_messages)) {
    chatMessages = cfg.chat_messages;
    renderChatMessages();
  }
  setCheckbox("cfgChatOnAccept", cfg.chat_on_accept_teammate ?? true);
  setCheckbox("cfgChatOnMine", cfg.chat_on_teammate_accept_mine ?? true);

  setCheckbox("cfgAutoFf", cfg.ff_reminder ?? false);
  setStepperValue("cfgFfTime", parseClock(ffAram) ?? 480);
  const killGate = Number.isFinite(cfg.ff_kill_diff_threshold) ? cfg.ff_kill_diff_threshold : 0;
  setCheckbox("cfgFfKillGate", killGate > 0);
  setStepperValue("cfgFfKillDiff", killGate > 0 ? killGate : 5);
  setStepperValue("cfgBenchRetryInterval", cfg.bench_retry_interval_ms ?? 80);
  setStepperValue("cfgManualSnipeMs", cfg.manual_snipe_interval_ms ?? 120);
  setSegValue("cfgClientCloseAction", cfg.client_close_action || "wait");
  setCheckbox("cfgCloseToTray", cfg.close_to_tray ?? true);
  setCheckbox("cfgAutoStart", cfg.auto_start ?? false);
  setCheckbox("cfgUpdatePrerelease", cfg.update_prerelease ?? false);
  setCheckbox("cfgDailyBackup", cfg.daily_backup ?? true);

  const aramProfile = Array.isArray(cfg.aram_profile) ? cfg.aram_profile : [];
  const mayhemProfile = Array.isArray(cfg.mayhem_profile) ? cfg.mayhem_profile : [];
  const chosenProfile = richerProfile(aramProfile, mayhemProfile);
  // The incoming config is the whole truth: weights and roster from a previous
  // account (or a previous load) must never survive into this one.
  replaceWeights(eloMap, {});
  replaceWeights(pkComparisonsMap, {});
  state.profileList =
    chosenProfile.length > 0
      ? chosenProfile
          .filter((p) => p.id > 0 && p.id < 10000)
          .map((p) => {
            if (typeof p.elo === "number" && Number.isFinite(p.elo)) eloMap[p.id] = p.elo;
            if (typeof p.matches === "number" && Number.isFinite(p.matches)) {
              pkComparisonsMap[p.id] = p.matches;
            }
            return {
              id: p.id,
              n: typeof p.name === "string" ? p.name : "",
              t: TIER_NAMES.includes(p.tier) ? p.tier : "未分類",
              f: FLAGS.includes(p.flag) ? p.flag : "",
              secSpell: isSupportedSecondarySpell(p.secondary_spell) ? p.secondary_spell : undefined,
            };
          })
      : createDefaultRoster();
  ensureAllBuiltinChampions(state.profileList);
  // Blank names (hand-edited files) fall back to the built-in name.
  for (const c of state.profileList) {
    if (!c.n) c.n = BUILTIN_CHAMPIONS.find((b) => b.id === c.id)?.n ?? `#${c.id}`;
  }

  const normalizedSaves = normalizeSaves(cfg.ranking_saves, cfg.active_ranking_save);
  state.rankingSaves = normalizedSaves.saves;
  state.activeRankingSave = normalizedSaves.activeId;
  // The active save is the working ranking from now on; an older manual save that differs is kept as a version.
  adoptLoadedSaves();
  // Undo steps describe the ranking as it was; when the reload replaced it (backup
  // restore, import) they would bring the old one back, so they go. A reload that
  // left the ranking alone (tray toggle, remembered spell) keeps them.
  if (!sameSnapshot(rankingBefore, snapshotNow()) || savesBefore !== state.rankingSaves.map((s) => s.id).join(",")) {
    clearRankingHistory();
    resetSortProgress();
  }

  renderRanking();
  fillTradeOptions();
  renderDefaultSpellPicker();
  renderSpellOverrideCount();
  refreshAutomationPage();
}

/** Title-bar connection text; the port is listed under 設定 → 疑難排解. */
function updateConnectionUI(connected: boolean) {
  const pill = document.getElementById("lcuPill");
  const label = pill?.querySelector("span");
  const text = connected ? "已連線" : "等待客戶端";
  pill?.classList.toggle("connected", connected);
  pill?.classList.toggle("warn", !connected);
  if (label && label.textContent !== text) label.textContent = text;
  if (!connected) setOverviewPhaseLabel(OFFLINE_LABEL);
}

/** Title-bar account badge: `gameName#tagLine`, hidden until LCU reports the account. */
function updateAccountPill(account: ActiveAccount | null) {
  const puuid = account?.puuid ?? "";
  if (puuid && puuid !== state.activePuuid) {
    // Champion stats are per account: recount them for the new one.
    state.activePuuid = puuid;
    refreshChampionStats();
  }
  const pill = document.getElementById("accountPill");
  if (!pill) return;
  if (!account) {
    pill.hidden = true;
    return;
  }
  pill.hidden = false;
  pill.textContent = account.display_name || "帳號";
}

/** Merge LCU names and new champions into `target`; returns whether anything changed. */
function mergeLcuChampions(target: TierChampion[], champs: ChampionItem[]): boolean {
  const byId = new Map(target.map((c) => [c.id, c]));
  const seen = new Set<number>();
  let changed = false;
  for (const item of champs) {
    if (!(item.id > 0 && item.id < 10000) || seen.has(item.id)) continue;
    seen.add(item.id);
    const existing = byId.get(item.id);
    if (existing) {
      // Update the localized name in place so the user's ordering is preserved.
      if (existing.n !== item.name) {
        existing.n = item.name;
        changed = true;
      }
    } else {
      const fresh: TierChampion = { id: item.id, n: item.name, t: "未分類", f: "" };
      target.push(fresh);
      byId.set(item.id, fresh);
      changed = true;
    }
  }
  return changed;
}

async function loadChampionsFromLcu() {
  try {
    const champs: ChampionItem[] = await invoke("get_champions");
    const valid = Array.isArray(champs) ? champs.filter((c) => c.id > 0 && c.id < 10000) : [];
    if (valid.length === 0) return;

    addLog("sys", `已載入 ${valid.length} 位繁中英雄名稱資料`, "本地 LCU 資產解析完成");

    // One shared ranking: keep the loaded list in sync for both modes.
    const changed = mergeLcuChampions(state.profileList, valid);

    renderRanking();
    fillTradeOptions();
    // Reconnects usually bring the same list: write only when it added or renamed something.
    if (changed) debouncedSaveConfig();
  } catch (err) {
    console.warn("Could not fetch champions yet:", err);
  }
}

function handleLcuEvent(event: LcuEvent) {
  if (event.uri === "/lol-gameflow/v1/gameflow-phase") {
    const phase = String(event.data);
    phaseEvents += 1;
    void updateGameflowPhase(phase);
  } else if (event.uri === "/lol-champ-select/v1/session") {
    handleChampSelectLiveUI(event.data);
  }
}

/* ---------- Queue mode mapping ---------- */
let currentQueueId: number | null = null;

function currentModeLabel(): string {
  return currentQueueId == null ? "模式未知" : queueModeLabel(currentQueueId);
}

async function refreshCurrentQueueId() {
  try {
    currentQueueId = await invoke<number | null>("get_current_queue_id");
    const mode = queueModeLabel(currentQueueId) === "Mayhem" ? "mayhem" : "aram";
    if (state.liveMode !== mode) {
      state.liveMode = mode;
      if (lastChampSelectData) renderOverviewColumns();
    }
  } catch (e) {
    console.warn("Could not resolve current queue id:", e);
  }
}

initOverview({
  primarySpellKeyFromUI,
  renderDefaultSpellPicker,
  renderSpellOverrideCount,
  saveConfigImmediate,
  // The nav item, not go(): matchHistory.ts listens to the click to know the page is showing.
  openLogPage: () => document.querySelector<HTMLElement>('.nav[data-go="log"]')?.click(),
  ffReminderText,
});
void initClientPanel();

/** Mirrors `modes::ff_reminder_allowed`: master switch, own switch, then the mode row. */
function ffReminderText(): string {
  if (!checkboxValue("cfgMasterEnabled", true)) return "總開關已關閉";
  if (!checkboxValue("cfgAutoFf", false)) return "未開啟";
  const label = queueModeLabel(currentQueueId);
  const mode = label === "Mayhem" ? "mayhem" : label === "ARAM" ? "aram" : "";
  if (!mode || !rowModes(modeScopeFromUI(), "ff_reminder").includes(mode)) return "這個模式沒有啟用";
  const time = mode === "mayhem" && modeValuesSplit ? storedFfTimeMayhem : formatClock(stepperValue("cfgFfTime", 480));
  const killGate = ffKillThresholdFromUI();
  return killGate ? `${time} 提醒（落後 ${killGate} 殺以上）` : `${time} 提醒`;
}

/** Counts phase events, so a poll answer that was asked for before one cannot undo it. */
let phaseEvents = 0;

/** Sync the phase (and queue label); `withSession` also pulls the champ select state, for a fresh connection. */
async function syncLivePhaseAndSession(withSession: boolean) {
  try {
    const asked = phaseEvents;
    const phase = await invoke<string | null>("get_gameflow_phase");
    if (asked === phaseEvents) await updateGameflowPhase(phase || "None");
    if (withSession && state.lastKnownPhase === "ChampSelect") {
      // Reconnecting mid-champ-select: adopt the backend verdicts before rendering.
      try {
        setChampUiState(await invoke<ChampSelectUiState>("get_champ_select_ui_state"));
      } catch (e) {
        console.warn("Could not load champ select ui state:", e);
      }
      const session = await invoke<any>("get_champ_select_session");
      if (session && state.lastKnownPhase === "ChampSelect") handleChampSelectLiveUI(session);
    }
  } catch (e) {
    console.warn("Could not sync initial gameflow phase:", e);
  }
}

const overviewStepOrder = ["Lobby", "Matchmaking", "ReadyCheck", "ChampSelect", "InProgress"];
let overviewStepIndex: number | undefined;

function setOverviewPhaseLabel(text: string) {
  const label = document.querySelector("#overviewPhase em");
  if (label && label.textContent !== text) label.textContent = text;
}

function renderOverviewSteps(current: number) {
  if (overviewStepIndex === current) return;
  overviewStepIndex = current;
  overviewStepOrder.forEach((stepPhase, index) => {
    const el = document.getElementById(`st-${stepPhase}`);
    el?.classList.toggle("done", current > index);
    el?.classList.toggle("now", current === index);
  });
  document.querySelectorAll(".plabels span").forEach((label, index) => {
    label.classList.toggle("now", current === index);
  });
}

function clearOverviewSteps() {
  renderOverviewSteps(-1);
}

async function updateGameflowPhase(phase: string) {
  const phaseChanged = phase !== state.lastKnownPhase;
  state.lastKnownPhase = phase;
  // Switch the main area and drop the champ select banners at once; the queue lookup below can take a while.
  if (phaseChanged) {
    if (phase === "ChampSelect") renderOverviewColumns();
    else resetOverviewMiniCards();
  }

  // The queue id can change between phases, so resolve it before labelling the phase.
  await refreshCurrentQueueId();
  if (state.lastKnownPhase !== phase) return;

  const modeLabel = currentModeLabel();
  const phaseLabel = PHASE_LABELS[phase] || phase;

  // Single phase indicator lives in the overview header (titlebar keeps only
  // the connection pill now).
  setOverviewPhaseLabel(`${phaseLabel} · ${modeLabel}`);

  // When connected to the LoL client home screen ("None") or room ("Lobby"), light up "大廳" (index 0).
  // In-game sub-phases light "遊戲中"; post-game phases mark every step done.
  const IN_GAME_PHASES = ["GameStart", "InProgress", "Reconnect"];
  const POST_GAME_PHASES = ["WaitingForStats", "PreEndOfGame", "EndOfGame"];
  const normalizedPhase = state.isLcuConnected && (phase === "None" || phase === "")
    ? "Lobby"
    : IN_GAME_PHASES.includes(phase) ? "InProgress" : phase;
  const currentIdx = POST_GAME_PHASES.includes(phase) ? overviewStepOrder.length : overviewStepOrder.indexOf(normalizedPhase);
  renderOverviewSteps(currentIdx);
  noteGamePhase(phase, currentQueueId);

  if (phaseChanged) {
    addLog("sys", `遊戲流程階段變更：${phase}`, "Gameflow Phase");
  }
}

/** The backend already played the sound (it works with the window closed to the tray). */
function notifyAccept() {
  if (activeSegValue("cfgAcceptNotify") === "notification") {
    showDesktopNotification("已自動接受對戰", "配對已確認，祝你遊戲順利。");
  }
}

// Initial bootstrap
fillTradeOptions();
renderRanking();
renderChatMessages();
writeModeSettingsToUI(state.modeSettings.aram);
renderSpellOverrideCount();
resetOverviewMiniCards();
void initLogHistory().catch(console.error);
addLog("sys", "ARAM 助手啟動完成", "讀取本地設定與 LCU 連線核心中...");
initLcuBackend().catch(console.error);
initUpdaterUi();
initSettingsData({ settleSaves });
