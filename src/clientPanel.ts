/**
 * What the player needs while the LoL client stays out of sight: the ready
 * check (accept / decline with a countdown), the champ select countdown, and a
 * button that opens the client. Also the 藏起客戶端 switch on the automation
 * page, shown only where the backend can hide the client (Windows).
 *
 * It adds its own elements at start-up: the ready-check banner under the phase
 * track (styled like the overview's other banners), the countdown inside the
 * header's phase line, the open-client button at the header's end, and the
 * switch under 保持 LoL 縮小 on the game page. main.ts only calls
 * `initClientPanel` and carries the setting through `hideClientFromUI` /
 * `applyHideClientConfig`. Styles live in styles.css.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** `client_panel::ReadyCheckView` from the backend. */
export interface ReadyCheckView {
  active: boolean;
  response: string;
  left_sec: number;
  auto_accept: boolean;
  raised: boolean;
}

interface ClientPanelState {
  hideSupported: boolean;
  hiddenWindows: number;
  readyCheck: ReadyCheckView;
}

/* ---------- Pure helpers ---------- */

/** Whole seconds left of `leftSec`, counted down from `receivedAt` (ms). */
export function secondsLeft(leftSec: number, receivedAt: number, now: number): number {
  if (!Number.isFinite(leftSec)) return 0;
  return Math.max(0, Math.ceil(leftSec - (now - receivedAt) / 1000));
}

/** The ready-check line: headline, detail and whether accept / decline apply. */
export function readyCheckLine(view: ReadyCheckView, left: number): { head: string; detail: string; buttons: boolean } | null {
  if (!view.active) return null;
  if (view.response === "Accepted") return { head: "已接受對戰", detail: `等其他人接受 · 剩 ${left} 秒`, buttons: false };
  if (view.response === "Declined") return { head: "已拒絕對戰", detail: "", buttons: false };
  const detail = view.auto_accept ? `剩 ${left} 秒 · 會自動接受` : `剩 ${left} 秒`;
  return { head: "找到對戰", detail, buttons: true };
}

/**
 * The backend just brought the app forward for this ready check: show the
 * overview, where the accept panel is. Only on that transition, so a player
 * who moves to another page during the countdown stays there.
 */
export function justRaised(prev: ReadyCheckView, next: ReadyCheckView): boolean {
  return next.active && next.raised && !(prev.active && prev.raised);
}

/**
 * The countdown after the overview's phase line, which already reads 選角 · <mode>,
 * so only the sub-phases other than the pick itself are named.
 */
export function champTimerText(phase: string, left: number): string {
  switch (phase) {
    case "PLANNING":
      return `· 預選剩 ${left} 秒`;
    case "FINALIZATION":
      return `· 最後準備剩 ${left} 秒`;
    case "GAME_STARTING":
      return "· 遊戲即將開始";
    default:
      return `· 剩 ${left} 秒`;
  }
}

/**
 * When the current champ select phase ends (epoch ms), from the session's
 * `timer` as received at `now`; null for an endless or unreadable timer.
 * Mirrors the backend's `phase_times_ms`.
 */
export function champSelectDeadline(session: any, now: number): { deadline: number; phase: string } | null {
  const timer = session?.timer;
  if (!timer || timer.isInfinite) return null;
  const adjusted = Number(timer.adjustedTimeLeftInPhase);
  if (!Number.isFinite(adjusted) || adjusted < 0 || !(Number(timer.totalTimeInPhase) > 0)) return null;
  let left = adjusted;
  const snapshot = Number(timer.internalNowInEpochMs);
  if (Number.isFinite(snapshot) && snapshot > 0 && now > snapshot) left = Math.max(0, adjusted - (now - snapshot));
  return { deadline: now + left, phase: String(timer.phase ?? "") };
}

/* ---------- Setting: 藏起客戶端 ---------- */

const HIDE_ID = "cfgHideClient";
let loadedHide = false;

/** `hide_client_window` for a save: the switch when shown, else the loaded value. */
export function hideClientFromUI(): boolean {
  const el = document.getElementById(HIDE_ID) as HTMLInputElement | null;
  return el ? el.checked : loadedHide;
}

/** Adopt `hide_client_window` from a loaded or pushed config. */
export function applyHideClientConfig(value: boolean | undefined) {
  loadedHide = value ?? false;
  const el = document.getElementById(HIDE_ID) as HTMLInputElement | null;
  if (el) el.checked = loadedHide;
  syncHideRow();
}

/** Short enough for the row summary, which the page shows while the switch is on. */
const HIDE_SUM = "搭配「保持 LoL 縮小」，不再彈出";
/** The whole sentence, on hover over the row. */
const HIDE_TIP = "開了「保持 LoL 縮小」時，改成直接藏起用戶端，不會彈出來又縮回去；進遊戲時還原成最小化";

/** Dims the row while off, like the page's own rows (it is added after the page paints them). */
function syncHideRow() {
  const el = document.getElementById(HIDE_ID) as HTMLInputElement | null;
  document.getElementById("auto-hide-client")?.classList.toggle("off", !!el && !el.checked);
}

function injectHideSwitch() {
  if (document.getElementById(HIDE_ID)) return;
  const anchor = document.getElementById("auto-minimize");
  if (!anchor) return;
  const feat = document.createElement("div");
  feat.className = "af-feat";
  feat.id = "auto-hide-client";
  feat.innerHTML = `
    <div class="af-fhead" title="${HIDE_TIP}">
      <span class="af-ftitle" id="t-hideClient">藏起客戶端（不彈出）</span>
      <span class="af-sum">${HIDE_SUM}</span>
      <label class="sw"><input type="checkbox" id="${HIDE_ID}" aria-labelledby="t-hideClient" aria-describedby="d-hideClient"><i></i></label>
      <span class="af-chev-sp"></span>
    </div>
    <span id="d-hideClient" hidden>${HIDE_TIP}</span>`;
  anchor.after(feat);
  const input = document.getElementById(HIDE_ID) as HTMLInputElement;
  input.checked = loadedHide;
  input.addEventListener("change", syncHideRow);
  syncHideRow();
}

/* ---------- Overview ---------- */

let readyCheck: ReadyCheckView = { active: false, response: "None", left_sec: 0, auto_accept: false, raised: false };
let readyCheckAt = 0;
let champDeadline: { deadline: number; phase: string } | null = null;
let inChampSelect = false;
let ticker: ReturnType<typeof setInterval> | undefined;
let busy = false;

/** Fills the sections overviewLayout.ts mounted; anything left out of the layout is skipped. */
function ensureOverviewElements() {
  // The ready-check banner: accept / decline and the countdown.
  const ready = document.getElementById("cpReady");
  if (ready && !ready.firstElementChild) {
    ready.innerHTML = `
      <div class="tx"><b id="cpReadyHead"></b><span class="cp-detail" id="cpReadyDetail"></span></div>
      <div class="btns" id="cpReadyBtns">
        <button type="button" class="btn" id="cpDecline">拒絕</button>
        <button type="button" class="btn primary" id="cpAccept">接受</button>
      </div>`;
    document.getElementById("cpAccept")?.addEventListener("click", () => void runAction("ready_check_accept", "接受對戰失敗"));
    document.getElementById("cpDecline")?.addEventListener("click", () => void runAction("ready_check_decline", "拒絕對戰失敗"));
  }

  // The champ select countdown continues the header's phase line: 選角 · ARAM · 剩 41 秒.
  const phase = document.getElementById("overviewPhase");
  if (phase && !document.getElementById("cpChampTimer")) {
    const timer = document.createElement("span");
    timer.className = "cp-left";
    timer.id = "cpChampTimer";
    timer.hidden = true;
    phase.append(timer);
  }

  // 打開 LoL 用戶端 lives in the tray menu; this only wires the button if the layout mounts it again.
  const open = document.getElementById("cpOpenClient");
  if (open && !open.dataset.wired) {
    open.dataset.wired = "1";
    open.addEventListener("click", () => void runAction("open_lol_client", "打開 LoL 用戶端失敗"));
  }
}

async function runAction(command: string, failTitle: string) {
  if (busy) return;
  busy = true;
  render();
  try {
    await invoke(command);
  } catch (e) {
    // The backend writes the failure to the log itself.
    console.warn(failTitle, e);
  } finally {
    busy = false;
    render();
  }
}

function render() {
  const now = Date.now();
  const box = document.getElementById("cpReady");
  if (box) {
    const line = readyCheckLine(readyCheck, secondsLeft(readyCheck.left_sec, readyCheckAt, now));
    box.hidden = !line;
    if (line) {
      document.getElementById("cpReadyHead")!.textContent = line.head;
      document.getElementById("cpReadyDetail")!.textContent = line.detail ? ` · ${line.detail}` : "";
      const btns = document.getElementById("cpReadyBtns")!;
      btns.hidden = !line.buttons;
      btns.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = busy));
    }
  }
  const timer = document.getElementById("cpChampTimer");
  if (timer) {
    const show = inChampSelect && champDeadline != null;
    timer.hidden = !show;
    if (show && champDeadline) {
      const left = Math.max(0, Math.ceil((champDeadline.deadline - now) / 1000));
      timer.textContent = champTimerText(champDeadline.phase, left);
    }
  }
  const open = document.getElementById("cpOpenClient") as HTMLButtonElement | null;
  if (open) open.disabled = busy;
  const ticking = readyCheck.active || (inChampSelect && champDeadline != null);
  if (ticking && ticker === undefined) ticker = setInterval(render, 250);
  if (!ticking && ticker !== undefined) {
    clearInterval(ticker);
    ticker = undefined;
  }
}

function adoptReadyCheck(view: ReadyCheckView) {
  // Navigation belongs to main.ts; its nav item does the switch.
  if (justRaised(readyCheck, view)) document.querySelector<HTMLElement>('.nav[data-go="overview"]')?.click();
  readyCheck = view;
  readyCheckAt = Date.now();
  render();
}

/** Adds the panel and switch, then follows the backend's ready-check and champ select events. */
export async function initClientPanel() {
  ensureOverviewElements();
  try {
    const state = await invoke<ClientPanelState>("get_client_panel_state");
    if (state.hideSupported) injectHideSwitch();
    adoptReadyCheck(state.readyCheck);
  } catch (e) {
    console.warn("Could not read the client panel state:", e);
  }
  await listen<ReadyCheckView>("client-ready-check", (event) => adoptReadyCheck(event.payload));
  await listen<{ connected: boolean }>("lcu-status", (event) => {
    if (event.payload.connected) return;
    inChampSelect = false;
    champDeadline = null;
    adoptReadyCheck({ ...readyCheck, active: false });
  });
  await listen<{ uri: string; eventType: string; data: any }>("lcu-event", (event) => {
    const { uri, eventType, data } = event.payload;
    if (uri === "/lol-gameflow/v1/gameflow-phase") {
      inChampSelect = String(data) === "ChampSelect";
      if (!inChampSelect) champDeadline = null;
      render();
    } else if (uri === "/lol-champ-select/v1/session") {
      if (eventType === "Delete") {
        champDeadline = null;
      } else {
        inChampSelect = true;
        champDeadline = champSelectDeadline(data, Date.now());
      }
      render();
    }
  });
  // A window opened from the tray in the middle of champ select missed the events so far.
  const session = await invoke<any>("get_champ_select_session").catch(() => null);
  if (session && !champDeadline) {
    inChampSelect = true;
    champDeadline = champSelectDeadline(session, Date.now());
    render();
  }
}
