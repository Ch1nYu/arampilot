/**
 * What the player needs while the LoL client stays out of sight: the ready
 * check (accept / decline with a countdown), the champ select countdown, and a
 * button that opens the client. Also the 藏起客戶端 switch on the automation
 * page, shown only where the backend can hide the client (Windows).
 *
 * Self-contained on purpose: it adds its own elements to the overview and the
 * automation page at start-up, so main.ts only calls `initClientPanel` and
 * carries the setting through `hideClientFromUI` / `applyHideClientConfig`.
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

/** Champ select timer phases, as the overview names them. */
export function champSelectPhaseLabel(phase: string): string {
  switch (phase) {
    case "PLANNING":
      return "預選";
    case "BAN_PICK":
      return "選角";
    case "FINALIZATION":
      return "最後準備";
    case "GAME_STARTING":
      return "遊戲即將開始";
    default:
      return "選角";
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

/** The panel's few rules, on the shared tokens and the .alert / .btn styles. */
const PANEL_CSS = `
#clientPanel .alert[hidden], #clientPanel .cp-timer[hidden], #clientPanel .btns[hidden] { display: none; }
#clientPanel .cp-detail { color: var(--muted); font-variant-numeric: tabular-nums; }
#clientPanel .cp-timer { margin: 12px 0; font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; }
.page-head .cp-open { margin-left: auto; }
`;

function injectStyle() {
  if (document.getElementById("clientPanelStyle")) return;
  const style = document.createElement("style");
  style.id = "clientPanelStyle";
  style.textContent = PANEL_CSS;
  document.head.append(style);
}

let readyCheck: ReadyCheckView = { active: false, response: "None", left_sec: 0, auto_accept: false, raised: false };
let readyCheckAt = 0;
let champDeadline: { deadline: number; phase: string } | null = null;
let inChampSelect = false;
let ticker: ReturnType<typeof setInterval> | undefined;
let busy = false;

function ensureOverviewElements() {
  const page = document.getElementById("p-overview");
  if (!page || document.getElementById("clientPanel")) return;
  const panel = document.createElement("div");
  panel.id = "clientPanel";
  panel.innerHTML = `
    <div class="alert cp-ready" id="cpReady" hidden>
      <div class="tx"><b id="cpReadyHead"></b><span class="cp-detail" id="cpReadyDetail"></span></div>
      <div class="btns" id="cpReadyBtns">
        <button type="button" class="btn" id="cpDecline">拒絕</button>
        <button type="button" class="btn primary" id="cpAccept">接受</button>
      </div>
    </div>
    <div class="cp-timer" id="cpChampTimer" hidden></div>`;
  const anchor = page.querySelector(".ptrack");
  if (anchor) anchor.after(panel);
  else page.prepend(panel);

  const head = page.querySelector(".page-head");
  const open = document.createElement("button");
  open.type = "button";
  open.className = "btn cp-open";
  open.id = "cpOpenClient";
  open.textContent = "打開 LoL 用戶端";
  open.title = "把 LoL 用戶端叫到前面；這場不再自動藏起或縮小";
  if (head) head.append(open);
  else panel.prepend(open);

  open.addEventListener("click", () => void runAction("open_lol_client", "打開 LoL 用戶端失敗"));
  document.getElementById("cpAccept")?.addEventListener("click", () => void runAction("ready_check_accept", "接受對戰失敗"));
  document.getElementById("cpDecline")?.addEventListener("click", () => void runAction("ready_check_decline", "拒絕對戰失敗"));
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
      timer.textContent = `${champSelectPhaseLabel(champDeadline.phase)}剩 ${left} 秒`;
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
  injectStyle();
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
}
