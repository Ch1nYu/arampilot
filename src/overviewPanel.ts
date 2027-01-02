import { invoke } from "@tauri-apps/api/core";
import { recordChampion, recordsForAccount, winRate } from "./championStats";
import { escapeHtml, img, thumb } from "./html";
import {
  augmentColumns,
  championName,
  damageShare,
  formatDuration,
  formatMatchTime,
  loadedMatches,
  personalHighlight,
  refreshStaleMatches,
  revealMatch,
  teamBlockHtml,
  teamBlocks,
  teamOf,
  watchMatches,
  type GameDetail,
  type MatchRecord,
  type PlayerStats,
} from "./matchHistory";
import { GUIDE_QUEUE_ID, guideCardHtml, guideUnavailableHtml, hasAllNames, loadGuideNames, type GuideNames } from "./mayhemGuide";
import { closePlayerMenu, initPlayerMenu, playerRowAttrs } from "./playerMenu";
import { queueModeLabel } from "./queues";
import { state } from "./state";
import { calculateScores } from "./tiers";
import { showToast } from "./toast";

/* What the overview shows outside champ select: the latest game, the running game or the offline note.
   Champ select itself stays in overview.ts. */

export type OverviewView = "offline" | "select" | "ingame" | "match";

const IN_GAME_PHASES = ["GameStart", "InProgress", "Reconnect"];
/** The game is over but the backend has not written its record yet (see `match_step` in lib.rs). */
const RECORD_OPEN_PHASES = ["WaitingForStats", "PreEndOfGame"];

/** `None` while connected is the client's home screen, not a missing client. */
export function overviewView(connected: boolean, phase: string): OverviewView {
  if (!connected) return "offline";
  if (phase === "ChampSelect") return "select";
  return IN_GAME_PHASES.includes(phase) ? "ingame" : "match";
}

export const currentView = () => overviewView(state.isLcuConnected, state.lastKnownPhase);

/** This account's newest game that was really played; records are stored oldest first. */
export function latestMatch(records: MatchRecord[], puuid: string): MatchRecord | null {
  return recordsForAccount(records, puuid).filter((r) => r.result !== "notPlayed").pop() ?? null;
}

const matchKey = (r: MatchRecord | null) => (r ? `${r.date} ${r.time} ${r.gameId}` : "");

/* ---------- the game that just ended ---------- */

/** The record is written within moments of leaving the stats screens; past this it is not coming. */
const RECORD_GRACE_MS = 15_000;
/** The backend's last detail retry is about 4 minutes after the game, and records carry the champ select time. */
const DETAIL_GRACE_MS = 60 * 60_000;

/** A played game whose record is not in the list yet, so the previous game must not pass for it. */
let awaiting: { mode: string; puuid: string; previousKey: string; closedAt: number | null } | null = null;
let gameMode = "";

/** Record the phase and queue the client is in; called after each phase sync, once the queue is known. */
export function noteGamePhase(phase: string, queueId: number | null) {
  const mode = queueModeLabel(queueId);
  gameMode = queueId == null ? "模式未知" : mode;
  const recorded = mode === "ARAM" || mode === "Mayhem";
  const inGame = IN_GAME_PHASES.includes(phase);
  // The game before this one may have been recorded off screen; read it now, so it cannot pass for this one later.
  if (inGame) refreshStaleMatches();
  if (inGame || (RECORD_OPEN_PHASES.includes(phase) && !awaiting)) {
    const { status, records } = loadedMatches();
    awaiting =
      recorded && status === "ready"
        ? { mode, puuid: state.activePuuid, previousKey: matchKey(latestMatch(records, state.activePuuid)), closedAt: null }
        : null;
  } else if (phase === "ChampSelect") {
    awaiting = null;
  }
  renderOverviewPanel();
}

/** Mode of the game still waiting for its record, or null once the newest record is that game. */
function awaitedMode(latest: MatchRecord | null): string | null {
  if (!awaiting) return null;
  const recordOpen = RECORD_OPEN_PHASES.includes(state.lastKnownPhase);
  if (!recordOpen) awaiting.closedAt ??= Date.now();
  const expired = awaiting.closedAt != null && Date.now() - awaiting.closedAt > RECORD_GRACE_MS;
  if (expired || awaiting.puuid !== state.activePuuid || awaiting.previousKey !== matchKey(latest)) {
    awaiting = null;
    return null;
  }
  return awaiting.mode;
}

const startedAt = (r: MatchRecord) => new Date(`${r.date}T${r.time}`).getTime();

function detailMayStillCome(r: MatchRecord): boolean {
  return r.gameId != null && Date.now() - startedAt(r) < DETAIL_GRACE_MS;
}

/* ---------- the running game ---------- */

/** What the backend knows about the running game (`get_current_match`); it outlives this page. */
interface CurrentMatch {
  championId: number;
  queueId: number | null;
  gameId: number | null;
}
/** An unknown champion or missing names are asked for again this often, on the 2.5 s poll. */
const LIVE_RETRY_MS = 5_000;

let live: CurrentMatch | null = null;
let guideNames: { championId: number; names: GuideNames } | null = null;
let liveAskedAt = -Infinity;
/** Bumped on leaving the game, so an answer about the previous game is dropped. */
let liveRun = 0;

function forgetLiveGame() {
  liveRun += 1;
  live = null;
  guideNames = null;
  liveAskedAt = -Infinity;
}

const guideShown = () => live != null && live.championId > 0 && live.queueId === GUIDE_QUEUE_ID;

/** Ask for whatever the in-game cards still miss; does nothing once everything is there. */
async function refreshLiveGame() {
  const matchDone = live != null && live.championId > 0 && live.queueId != null;
  const namesDone = !guideShown() || (guideNames?.championId === live?.championId && hasAllNames(live!.championId, guideNames!.names));
  if ((matchDone && namesDone) || Date.now() - liveAskedAt < LIVE_RETRY_MS) return;
  liveAskedAt = Date.now();
  const run = liveRun;
  try {
    if (!matchDone) {
      const answer = await invoke<CurrentMatch | null>("get_current_match");
      if (run !== liveRun) return;
      live = answer;
      renderOverviewPanel();
    }
    if (guideShown()) {
      const { championId } = live!;
      const names = await loadGuideNames(championId);
      if (run !== liveRun) return;
      guideNames = { championId, names };
      renderOverviewPanel();
    }
  } catch (e) {
    console.warn("Could not load the running game:", e);
  }
}

/* ---------- markup ---------- */

function noteCardHtml(title: string, avatar: string, line: string, note: string): string {
  return `<div class="card"><h3>${title}</h3><div class="hero">${avatar ? `<span class="avatar">${avatar}</span>` : ""}<div><div class="nm idle">${line}</div>${
    note ? `<div class="meta">${note}</div>` : ""
  }</div></div></div>`;
}

/** My game in one row above the table: who I played and how it went. The full card is on the 紀錄 page. */
function myResultHtml(r: MatchRecord, detail: GameDetail, me: PlayerStats): string {
  const name = championName(me.championId);
  const meta = [queueModeLabel(r.queueId), formatMatchTime(r.date, r.time), formatDuration(detail.durationSec)];
  const highlight = personalHighlight(detail);
  return `<div class="ov-sum"><div class="who">${thumb(me.championId, name)}<div><div class="nm"><b>${escapeHtml(name)}</b><span class="res ${
    me.win ? "win" : "loss"
  }">${me.win ? "勝" : "敗"}</span></div><div class="meta">${escapeHtml(meta.join(" · "))}</div></div></div><div class="kda"><b>${me.kills} / ${me.deaths} / ${
    me.assists
  }</b><span>傷害佔 ${damageShare(me, teamOf(detail, me))}%</span></div>${highlight ? `<div class="hl">${escapeHtml(highlight)}</div>` : ""}</div>`;
}

function summaryHtml(r: MatchRecord, detail: GameDetail, title: string): string {
  const { itemNames } = loadedMatches();
  const players = detail.players;
  const me = players.find((p) => p.isMe);
  const maxDamage = Math.max(...players.map((p) => p.damageToChampions));
  const teams = teamBlocks(players)
    .map((t) =>
      teamBlockHtml(t.title, t.players, maxDamage, championName, itemNames, (p) =>
        playerRowAttrs({
          name: p.name,
          championId: p.championId,
          champion: championName(p.championId),
          isMe: p.isMe,
          gameId: r.gameId ?? 0,
          startedAt: startedAt(r),
          puuid: p.puuid ?? "",
          summonerId: p.summonerId ?? 0,
          gameName: p.gameName ?? "",
          tagLine: p.tagLine ?? "",
        }),
      ),
    )
    .join("");
  // Without me in the game there is no "my team" to narrow to.
  const toggle = me
    ? `<span class="seg" role="group" aria-label="顯示的隊伍"><button type="button" data-teams="mine">我方</button><button type="button" data-teams="both">雙方</button></span>`
    : "";
  // Without me there is no row of mine to carry the time.
  const when = me ? "" : `<span class="sub">${escapeHtml(formatMatchTime(r.date, r.time))}</span>`;
  const more =
    r.gameId == null
      ? ""
      : `<button type="button" class="ov-more" data-view-match="${r.gameId}">查看完整紀錄<svg class="ic" aria-hidden="true"><use href="#i-chev"></use></svg></button>`;
  return `<div class="ov-head"><h3>${title}${when}</h3>${more}${toggle}</div><div class="mdetail still ov-match">${
    me ? myResultHtml(r, detail, me) : ""
  }<div class="teams ov-teams${me ? "" : " no-me"}" style="--augs:${augmentColumns(players)}">${teams}</div></div>`;
}

function latestMatchHtml(title: string): string {
  const { status, records } = loadedMatches();
  if (status === "loading") return noteCardHtml(title, "", "正在讀取對戰紀錄…", "");
  if (status === "error") return noteCardHtml(title, "", "讀不到對戰紀錄", "到「紀錄」頁可以看到原因。");
  const latest = latestMatch(records, state.activePuuid);
  // Without a client nothing new can arrive, so the newest local record is simply what there is.
  const mode = state.isLcuConnected ? awaitedMode(latest) : null;
  if (mode) return noteCardHtml(title, "", "正在整理上一場詳細數據…", `${escapeHtml(mode)} · 補齊後會自動更新`);
  if (!latest) {
    return noteCardHtml(title, "", "這個帳號還沒有對戰紀錄", "打完一場 ARAM 或 Mayhem 後，戰績和隊伍數據會顯示在這裡。");
  }
  if (latest.detail?.players.length) return summaryHtml(latest, latest.detail, title);
  const champId = recordChampion(latest);
  const known = [
    champId ? championName(champId) : "",
    queueModeLabel(latest.queueId),
    formatMatchTime(latest.date, latest.time),
    latest.result === "win" ? "勝" : latest.result === "loss" ? "敗" : "",
  ]
    .filter(Boolean)
    .map(escapeHtml)
    .join(" · ");
  const avatar = champId ? img(champId, championName(champId)) : "";
  if (detailMayStillCome(latest)) {
    return state.isLcuConnected
      ? noteCardHtml(title, avatar, "正在整理上一場詳細數據…", `${known}<br>補齊後會自動更新`)
      : noteCardHtml(title, avatar, "這場還沒有詳細數據", `${known}<br>連上客戶端後會自動補齊`);
  }
  return noteCardHtml(title, avatar, "這場沒有詳細數據", `${known}<br>客戶端沒有提供這場的隊伍數據`);
}

function inGameHtml(): string {
  const title = { GameStart: "正在進入遊戲", Reconnect: "等待重新連線" }[state.lastKnownPhase] ?? "遊戲進行中";
  const facts = (record = "") =>
    `<dl><dt>模式</dt><dd>${escapeHtml(live?.queueId == null ? gameMode : queueModeLabel(live.queueId))}</dd><dt>投降提醒</dt><dd>${escapeHtml(
      ffReminderText(),
    )}</dd>${record}</dl>`;
  if (!live || !(live.championId > 0)) {
    return `<div class="card ov-live"><h3>${title}</h3>${facts()}<div class="ov-cap">打完後，這裡會顯示這場的戰績。</div></div>`;
  }
  const id = live.championId;
  const name = championName(id);
  const ranked = state.profileList.find((c) => c.id === id);
  const score = calculateScores(state.profileList)[id];
  const standing = ranked ? `${ranked.t}${score == null ? "" : ` ${score} 分`}` : "";
  const stat = state.championStats.get(id);
  const record = stat?.games ? `<dt>你的紀錄</dt><dd>${stat.games} 場 · 勝率 ${Math.round(winRate(stat) * 100)}%</dd>` : "";
  // The queue decides the card: before it is known, neither the data nor "not covered" is right.
  const guide =
    live.queueId == null
      ? ""
      : guideShown()
        ? guideCardHtml(id, guideNames?.championId === id ? guideNames.names : null)
        : guideUnavailableHtml();
  return `<div class="ov-ingame"><div class="card ov-live"><h3>${title}</h3><div class="hero"><span class="avatar">${img(id, name)}</span><div><div class="nm">${escapeHtml(
    name,
  )}</div>${standing ? `<div class="meta">${escapeHtml(standing)}</div>` : ""}</div></div>${facts(record)}</div>${guide}</div>`;
}

function offlineHtml(): string {
  const { status, records } = loadedMatches();
  const note = `<div class="card ov-offline"><b>找不到 LoL 客戶端</b><span>開啟客戶端後會自動連線。</span></div>`;
  const hasLocal = status === "ready" && latestMatch(records, state.activePuuid);
  return `${note}${hasLocal ? latestMatchHtml("本機的上一場對戰") : ""}`;
}

/* ---------- rendering ---------- */

let ffReminderText: () => string = () => "";
let shownView: OverviewView | null = null;
let shownHtml = "";
let showBoth = false;

function applyTeams(panel: HTMLElement) {
  panel.querySelector(".ov-teams")?.classList.toggle("both", showBoth);
  panel.querySelectorAll<HTMLElement>("[data-teams]").forEach((b) => {
    const on = (b.dataset.teams === "both") === showBoth;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
}

/** Show the block for the current phase. Unchanged markup is left alone: the 2.5 s poll lands here too. */
export function renderOverviewPanel() {
  const select = document.getElementById("ovSelect");
  const panel = document.getElementById("ovPanel");
  if (!select || !panel) return;
  const view = currentView();
  if (view !== shownView) {
    closePlayerMenu();
    shownView = view;
    if (view !== "ingame") forgetLiveGame();
    select.hidden = view !== "select";
    panel.hidden = view === "select";
  }
  const html =
    view === "select" ? "" : view === "ingame" ? inGameHtml() : view === "offline" ? offlineHtml() : latestMatchHtml("上一場對戰");
  if (view === "ingame") void refreshLiveGame();
  if (html === shownHtml) return;
  shownHtml = html;
  panel.innerHTML = html;
  applyTeams(panel);
}

export function initOverviewPanel(deps: { openLogPage: () => void; ffReminderText: () => string }) {
  ffReminderText = deps.ffReminderText;
  watchMatches(renderOverviewPanel);
  const panel = document.getElementById("ovPanel");
  if (!panel) return;
  const viewMatch = (gameId: number) => {
    deps.openLogPage();
    revealMatch(gameId);
  };
  panel.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("[data-guide-source]")) {
      invoke("open_guide_source").catch(() => showToast("無法開啟瀏覽器"));
      return;
    }
    const more = (e.target as HTMLElement).closest<HTMLElement>("[data-view-match]");
    if (more) return viewMatch(Number(more.dataset.viewMatch));
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-teams]");
    if (!btn) return;
    showBoth = btn.dataset.teams === "both";
    applyTeams(panel);
  });
  initPlayerMenu(panel, {
    viewMatch,
    client: () => ({ connected: state.isLcuConnected, phase: state.lastKnownPhase }),
  });
}
