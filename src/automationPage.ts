// Automation page: one feature list with a value summary per row, a chevron
// that expands one row's parameters at a time, and a side sheet for the
// collections (friends, remembered spells, chat lines).

import type { ModeSettings } from "./types";
import { ROW_SUPPORTED, normalizeModeSettings, toggleScopeMode, type ModeRow, type ModeScopeState } from "./modeSettings";
import { formatClock } from "./formControls";

export type AutomationMode = "aram" | "mayhem";

export function modeSettingsPair(aram?: ModeSettings, mayhem?: ModeSettings): Record<AutomationMode, ModeSettings> {
  return {
    aram: normalizeModeSettings(aram ?? mayhem),
    mayhem: normalizeModeSettings(mayhem ?? aram),
  };
}

/** One switch drives both stored minimize flags; either one on shows it on. */
export function keepMinimizedFromConfig(afterAccept?: boolean, inChampSelect?: boolean): boolean {
  return Boolean(afterAccept) || Boolean(inChampSelect);
}

/* ---------- Summaries (pure) ---------- */

const NOTIFY_LABEL: Record<string, string> = { mute: "靜音", sound: "提示音", notification: "系統通知" };
const STRATEGY_LABEL: Record<string, string> = { highest_score: "最高分", only_top_tiers: "本命 / 愛角" };
const FRIEND_LABEL: Record<string, string> = { manual: "好友手動", auto_accept: "好友同意", same_as_stranger: "好友同路人規則" };

const trimNumber = (v: number, dp = 1) => String(Math.round(v * 10 ** dp) / 10 ** dp);

export interface SummaryInput {
  acceptDelay: number;
  acceptNotify: string;
  inviteGroups: number;
  invitePeople: number;
  primaryKey: string;
  secondaryName: string;
  cardStrategy: string;
  cardAuto: boolean;
  benchDiff: number;
  benchAuto: boolean;
  tradeDiff: number;
  friendPolicy: string;
  chatCount: number;
  ffSeconds: number;
  ffSound: boolean;
  ffToast: boolean;
  ffClip: boolean;
  queueSolo: boolean;
}

/** The value line shown at the right of each feature row. */
export function featureSummaries(v: SummaryInput): Record<string, string> {
  const ffWays = [v.ffSound && "提示音", v.ffToast && "通知", v.ffClip && "複製"].filter(Boolean).join("、");
  const invite = [v.inviteGroups > 0 && `${v.inviteGroups} 組`, v.invitePeople > 0 && `${v.invitePeople} 人`]
    .filter(Boolean)
    .join(" · ");
  return {
    accept: `${trimNumber(v.acceptDelay)} 秒 · ${NOTIFY_LABEL[v.acceptNotify] ?? NOTIFY_LABEL.sound}`,
    invite: invite || "未選好友",
    spells: `${v.primaryKey} 閃現 · ${v.secondaryName}`,
    card: `${STRATEGY_LABEL[v.cardStrategy] ?? STRATEGY_LABEL.highest_score} · ${v.cardAuto ? "自動選" : "只建議"}`,
    bench: `${v.benchDiff} 分 · ${v.benchAuto ? "自動換" : "只建議"}`,
    trade: `${v.tradeDiff} 分 · ${FRIEND_LABEL[v.friendPolicy] ?? FRIEND_LABEL.manual}`,
    chat: `${v.chatCount} 則`,
    ff: `${formatClock(v.ffSeconds)} · ${ffWays || "無提示"}`,
    queue: v.queueSolo ? "組排與單排" : "僅組排",
  };
}

/* ---------- Upgrade checks (pure) ---------- */

const MODE_NAMES: Record<string, string> = { aram: "ARAM", mayhem: "Mayhem", normal: "一般", arena: "競技場", other: "其他", ranked: "積分" };
export const modeNames = (list: string[]) => (list.length ? list.map((m) => MODE_NAMES[m] ?? m).join("、") : "無");

const ROW_LABEL: Record<ModeRow, string> = {
  auto_accept: "自動接受對戰",
  minimize_client: "保持 LoL 縮小",
  auto_honor_party: "按讚組排隊友",
  auto_play_again: "跳過結算回大廳",
  auto_start_queue: "房主自動開始配對",
  champ_select: "選角",
  ff_reminder: "投降提醒",
};

/** Lines for the one-time "unify modes" dialog: each legacy per-feature rule, then the mode row. */
export function legacyModeLines(state: ModeScopeState): string[] {
  const rows = (Object.keys(ROW_SUPPORTED) as ModeRow[]).filter((row) => state.feature_mode_overrides[row]);
  return [
    ...rows.map((row) => `${ROW_LABEL[row]}：${modeNames(state.feature_mode_overrides[row] ?? [])}`),
    `其他功能：${modeNames(state.mode_scope)}`,
  ];
}

const SPLIT_FIELDS: [keyof ModeSettings, string][] = [
  ["auto_card_select", "開局選卡"],
  ["card_select_strategy", "選卡策略"],
  ["auto_card_execute", "選卡執行"],
  ["card_select_delay_sec", "選卡等待"],
  ["auto_bench_swap", "板凳換角"],
  ["auto_bench_execute", "板凳執行"],
  ["bench_diff_threshold", "板凳分差門檻"],
  ["lock_stop_bench", "鎖定的英雄不換出"],
  ["stop_bench_remaining_sec", "最後幾秒停止搶角"],
  ["auto_trade", "隊友換角"],
  ["trade_accept_diff", "接受分差"],
  ["trade_reject_tiers", "絕不換出"],
  ["friend_trade_policy", "好友發起時"],
  ["default_secondary_spell", "預設副技能"],
];

function showSplitValue(key: keyof ModeSettings, value: unknown, spellName: (id: number) => string): string {
  if (typeof value === "boolean") {
    if (key === "auto_card_execute" || key === "auto_bench_execute") return value ? "自動" : "只建議";
    return value ? "開" : "關";
  }
  if (key === "card_select_strategy") return STRATEGY_LABEL[String(value)] ?? String(value);
  if (key === "friend_trade_policy") return (FRIEND_LABEL[String(value)] ?? String(value)).replace("好友", "");
  if (key === "trade_reject_tiers") return Array.isArray(value) && value.length ? value.join("、") : "不限";
  if (key === "default_secondary_spell") return spellName(Number(value));
  return String(value);
}

/**
 * Differences between the stored ARAM and Mayhem values (and reminder
 * times), as `label：ARAM a ／ Mayhem b` lines. Empty when one set fits both.
 */
export function splitValueLines(
  aram: ModeSettings,
  mayhem: ModeSettings,
  ffAram: string,
  ffMayhem: string,
  spellName: (id: number) => string = String,
): string[] {
  const lines = SPLIT_FIELDS.filter(([key]) => JSON.stringify(aram[key]) !== JSON.stringify(mayhem[key])).map(
    ([key, label]) =>
      `${label}：ARAM ${showSplitValue(key, aram[key], spellName)} ／ Mayhem ${showSplitValue(key, mayhem[key], spellName)}`,
  );
  if (ffAram !== ffMayhem) lines.push(`投降提醒時間：ARAM ${ffAram} ／ Mayhem ${ffMayhem}`);
  return lines;
}

/* ---------- Mode chips ---------- */

let scopeState: ModeScopeState = { mode_scope: ["aram", "mayhem"], feature_mode_overrides: {} };

export function modeScopeFromUI(): ModeScopeState {
  return {
    mode_scope: [...scopeState.mode_scope],
    feature_mode_overrides: Object.fromEntries(
      Object.entries(scopeState.feature_mode_overrides).map(([row, list]) => [row, [...(list ?? [])]]),
    ),
  };
}

export function applyModeScopeToUI(state: ModeScopeState) {
  scopeState = state;
  renderModeScope();
}

function renderModeScope() {
  document.querySelectorAll<HTMLElement>("#cfgModeScope button").forEach((button) => {
    const on = scopeState.mode_scope.includes(button.dataset.v ?? "");
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  });
}

/* ---------- Rows, summaries and sheets ---------- */

let openFeature: string | null = null;
let summaryInput: () => SummaryInput = () => {
  throw new Error("automation page not initialised");
};

function setOpen(id: string | null) {
  openFeature = id;
  document.querySelectorAll<HTMLElement>("#p-auto .af-feat").forEach((feat) => {
    const chev = feat.querySelector<HTMLElement>(".af-chev");
    const params = feat.querySelector<HTMLElement>(".af-params");
    if (!chev || !params) return;
    const open = feat.id === id;
    feat.classList.toggle("open", open);
    chev.setAttribute("aria-expanded", String(open));
    params.hidden = !open;
  });
}

function segValue(id: string): string {
  return document.querySelector<HTMLElement>(`#${id} .on`)?.dataset.v ?? "";
}

function checked(id: string): boolean {
  return (document.getElementById(id) as HTMLInputElement | null)?.checked ?? false;
}

/** Repaint everything derived from the controls: summaries, off rows, conditional rows, master dim. */
export function refreshAutomationPage() {
  const page = document.getElementById("p-auto");
  if (!page) return;
  const sums = featureSummaries(summaryInput());
  page.querySelectorAll<HTMLElement>("[data-sum]").forEach((el) => {
    el.textContent = sums[el.dataset.sum ?? ""] ?? "";
  });
  page.querySelectorAll<HTMLElement>(".af-feat").forEach((feat) => {
    const sw = feat.querySelector<HTMLInputElement>(".af-fhead .sw input");
    feat.classList.toggle("off", !!sw && !sw.checked);
  });
  page.querySelectorAll<HTMLElement>("[data-when]").forEach((row) => {
    const [id, value] = (row.dataset.when ?? "").split(":");
    row.hidden = value === undefined ? !checked(id) : segValue(id) !== value;
  });
  document.getElementById("autoBody")?.classList.toggle("off-all", !checked("cfgMasterEnabled"));
}

let sheetReturnFocus: HTMLElement | null = null;

function openSheet(name: string, from: HTMLElement | null) {
  const sheet = document.getElementById("autoSheet");
  const title = document.getElementById("autoSheetTitle");
  if (!sheet || !title) return;
  sheet.querySelectorAll<HTMLElement>(".af-sheet-panel").forEach((panel) => {
    panel.hidden = panel.dataset.panel !== name;
    if (!panel.hidden) title.textContent = panel.dataset.title ?? "";
  });
  sheetReturnFocus = from;
  sheet.hidden = false;
  const scrim = document.getElementById("autoScrim");
  if (scrim) scrim.hidden = false;
  document.getElementById("autoSheetClose")?.focus();
}

export function closeAutomationSheet() {
  const sheet = document.getElementById("autoSheet");
  if (!sheet || sheet.hidden) return;
  sheet.hidden = true;
  const scrim = document.getElementById("autoScrim");
  if (scrim) scrim.hidden = true;
  sheetReturnFocus?.focus();
  sheetReturnFocus = null;
}

function trapSheetTab(e: KeyboardEvent, sheet: HTMLElement) {
  const focusables = [...sheet.querySelectorAll<HTMLElement>("button, input, [tabindex]:not([tabindex='-1'])")].filter(
    (el) => el.offsetParent !== null && !(el as HTMLButtonElement).disabled,
  );
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

/**
 * Wire the page. `input` reads the current control values for the summaries;
 * `onChange` saves. Returns `enterAutomation(id?)`, which collapses every row
 * or, given a feature id, opens that row and scrolls it into view.
 */
export function initAutomationPage(input: () => SummaryInput, onChange: () => void) {
  summaryInput = input;
  const page = document.getElementById("p-auto");
  if (!page) return () => {};

  page.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const chip = target.closest<HTMLButtonElement>("#cfgModeScope button[data-v]");
    if (chip) {
      scopeState = toggleScopeMode(scopeState, chip.dataset.v ?? "");
      renderModeScope();
      onChange();
      return;
    }
    const sheetLink = target.closest<HTMLElement>("[data-sheet]");
    if (sheetLink) {
      openSheet(sheetLink.dataset.sheet ?? "", sheetLink);
      return;
    }
    if (target.closest("#autoSheetClose") || target.id === "autoScrim") {
      closeAutomationSheet();
      return;
    }
    if (target.closest(".sw, .af-params")) return;
    const head = target.closest<HTMLElement>(".af-fhead[data-toggle]");
    const feat = head?.closest<HTMLElement>(".af-feat");
    if (feat) setOpen(openFeature === feat.id ? null : feat.id);
  });
  page.addEventListener("keydown", (event) => {
    const sheet = document.getElementById("autoSheet");
    if (!sheet || sheet.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeAutomationSheet();
    } else if (event.key === "Tab") {
      trapSheetTab(event, sheet);
    }
  });
  for (const type of ["change", "click", "input"]) page.addEventListener(type, () => refreshAutomationPage());
  document.getElementById("advancedTiming")?.addEventListener("change", () => refreshAutomationPage());
  // The first paint waits for main.ts to load the config (applyConfigToUI).
  renderModeScope();

  return (id?: string) => {
    closeAutomationSheet();
    const target = id ? document.getElementById(id) : null;
    setOpen(target?.classList.contains("af-feat") ? target.id : null);
    if (target) target.scrollIntoView({ block: "center" });
  };
}
