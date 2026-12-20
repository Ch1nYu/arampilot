import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { BUILTIN_CHAMPIONS } from "./champions";
import { ICON, augmentIconUrl, escapeHtml, itemIconUrl, loadScreenUrl } from "./html";
import { isImeKey } from "./keyboard";
import {
  aggregateByChampion,
  avgDamageShare,
  championGames,
  kdaRatio,
  MIN_SAMPLE,
  recordsForAccount,
  sortStats,
  unownedGames,
  winRate,
  type ChampionStat,
  type StatSortKey,
} from "./championStats";
import { queueModeLabel } from "./queues";
import { state } from "./state";

/** One execution-log line of one game, as the backend stored it. */
export interface MatchLogLine {
  date: string;
  time: string;
  kind: "act" | "skip" | "sys" | "err";
  title: string;
  reason: string;
}

/** Rarity of a hex/augment pick; empty when the backend could not resolve it. */
export type AugmentRarity = "silver" | "gold" | "prismatic" | "";

/** One augment the player picked, with the name the backend looked up at write time. */
export interface AugmentPick {
  id: number;
  name: string;
  rarity: AugmentRarity;
}

/** One participant of a finished game, from LCU `/lol-match-history/v1/games/{gameId}`. */
export interface PlayerStats {
  teamId: number;
  win: boolean;
  isMe: boolean;
  /** `gameName#tagLine`; empty when the client did not report it. */
  name: string;
  championId: number;
  level: number;
  kills: number;
  deaths: number;
  assists: number;
  damageToChampions: number;
  damageTaken: number;
  healing: number;
  /** Seconds this player crowd-controlled others; records stored before it existed have no value (read as 0). */
  ccSec?: number;
  gold: number;
  items: number[];
  augments: AugmentPick[];
  spells: number[];
}

/** Everything the client still knows about one game; old records have no `detail`. */
export interface GameDetail {
  durationSec: number;
  players: PlayerStats[];
}

/** One collected game; `get_match_history` returns these oldest first. */
export interface MatchRecord {
  gameId: number | null;
  date: string; // YYYY-MM-DD, champ select start
  time: string; // HH:MM:SS, champ select start
  queueId: number | null;
  championId: number | null;
  /** The account that played it; absent in records written before 0.5. */
  puuid?: string;
  result: "win" | "loss" | "notPlayed" | "unknown";
  actions: string[];
  log: MatchLogLine[];
  /** Full stats of the game; absent for records the client can no longer supply. */
  detail?: GameDetail;
  /** Ranking save active when the game started; absent in older records. */
  rankingSave?: string;
}

/** `2026-11-25` + `20:31:07` -> `11/25 20:31`; malformed input keeps `time` as given. */
export function formatMatchTime(date: string, time: string): string {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})/.exec(time);
  if (!d || !t) return time;
  return `${d[2]}/${d[3]} ${t[1]}:${t[2]}`;
}

export function resultLabel(result: MatchRecord["result"]): { text: string; cls: "win" | "loss" | "other" } {
  switch (result) {
    case "win":
      return { text: "勝", cls: "win" };
    case "loss":
      return { text: "敗", cls: "loss" };
    case "notPlayed":
      return { text: "沒開打", cls: "other" };
    default:
      return { text: "未知", cls: "other" };
  }
}

export function actionsText(actions: string[]): string {
  return actions.length ? actions.join(" · ") : "沒有動作";
}

/** `70805` -> `70.8k`; values under 1000 stay whole numbers (`999` -> `999`). */
export function formatK(n: number): string {
  if (!Number.isFinite(n)) return "—";
  return n < 1000 ? String(Math.round(n)) : `${(n / 1000).toFixed(1)}k`;
}

/** `1127` -> `18:47` (m:ss; games never pass an hour). */
export function formatDuration(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

const kindLabel = (kind: string) =>
  ({ act: "執行", skip: "略過", sys: "系統", err: "錯誤" } as Record<string, string>)[kind] ?? "系統";

/** Same markup as `renderLogs` in `logs.ts`, because these lines are the same log. */
function logLinesHtml(lines: MatchLogLine[]): string {
  if (!lines.length) return `<div class="card-desc">這場沒有紀錄。</div>`;
  return lines
    .map(
      (r) => `
    <div class="e">
      <span class="t">${escapeHtml(r.time)}</span>
      <span class="tag ${escapeHtml(r.kind)}">${kindLabel(r.kind)}</span>
      <div>${escapeHtml(r.title)}<span class="reason">${escapeHtml(r.reason)}</span></div>
    </div>`,
    )
    .join("");
}

/* ---------- personal card of one game ---------- */

/** The players on my team, me included. */
export function teamOf(detail: GameDetail, me: PlayerStats): PlayerStats[] {
  return detail.players.filter((p) => p.teamId === me.teamId);
}

/** CC seconds; records written before the field existed count as 0, so they never win rule 4. */
const ccSec = (p: PlayerStats) => p.ccSec ?? 0;

/** Damage per gold; a zero gold reads as 1 so the ratio stays finite. */
const goldEfficiency = (p: PlayerStats) => p.damageToChampions / Math.max(p.gold, 1);

/** My share of the team's champion damage, in whole percent. */
function damageShare(me: PlayerStats, team: PlayerStats[]): number {
  const total = team.reduce((sum, p) => sum + p.damageToChampions, 0);
  return total > 0 ? Math.round((100 * me.damageToChampions) / total) : 0;
}

/**
 * The one line worth reading about my game: the first rule that holds, where "first" means no
 * teammate is strictly greater (a tie counts as first). Null when nothing holds or I am not in it.
 */
export function personalHighlight(detail: GameDetail): string | null {
  const me = detail.players.find((p) => p.isMe);
  if (!me) return null;
  const team = teamOf(detail, me);
  const lead = (value: (p: PlayerStats) => number) => team.every((p) => value(me) >= value(p));
  const share = damageShare(me, team);
  if (detail.players.every((p) => me.damageToChampions >= p.damageToChampions))
    return `全場最高輸出，佔全隊傷害 ${share}%`;
  if (lead((p) => p.damageToChampions)) return `隊上主輸出，佔全隊傷害 ${share}%`;
  if (lead((p) => p.damageTaken)) return `承受 ${formatK(me.damageTaken)} 傷害，全隊最多`;
  if (ccSec(me) > 0 && lead(ccSec)) return `控場 ${ccSec(me)} 秒，全隊最多`;
  if (me.healing > 0 && lead((p) => p.healing)) return `治療 ${formatK(me.healing)}，全隊最多`;
  if (lead(goldEfficiency)) return `花錢效率全隊最高（每 1 金 ${goldEfficiency(me).toFixed(2)} 傷害）`;
  if (lead((p) => p.assists)) return `助攻 ${me.assists}，全隊最多`;
  return null;
}

/** The team-table column a card row compares. */
export type CompareKey = "damageToChampions" | "damageTaken" | "gold";

/** How my number compares with my team; rank is 1-based and ties share the better rank. */
export interface TeamCompare {
  mine: number;
  avg: number;
  max: number;
  /** 0 when the game has no isMe player, because then there is no team to compare with. */
  rank: number;
}

export function teamCompare(detail: GameDetail, key: CompareKey): TeamCompare {
  const me = detail.players.find((p) => p.isMe);
  const team = me ? teamOf(detail, me) : [];
  if (!me || !team.length) return { mine: 0, avg: 0, max: 0, rank: 0 };
  const mine = me[key];
  return {
    mine,
    avg: team.reduce((sum, p) => sum + p[key], 0) / team.length,
    max: Math.max(...team.map((p) => p[key])),
    rank: 1 + team.filter((p) => p[key] > mine).length,
  };
}

/* ---------- expanded game detail ---------- */

/** Shared augment icons; each view controls their size in CSS. */
function augmentIconsHtml(augments: AugmentPick[]): string {
  return augments
    .slice(0, 6)
    .map((a) => {
      const rarity = a.rarity ? ` aug-${a.rarity}` : "";
      const label = a.name.trim() || `#${a.id}`;
      return `<img class="aug${rarity}" src="${escapeHtml(augmentIconUrl(a.id))}" data-n="${escapeHtml(label)}" alt="" loading="lazy" title="${escapeHtml(label)}">`;
    })
    .join("");
}

/** The same grid as `.pl` so the numbers line up. */
const tableHeadHtml = `<div class="hd"><span>英雄</span><span>玩家</span><span class="num kda">KDA</span><span class="num dmg">傷害</span><span class="num taken">承受</span><span class="num gold">金錢</span><span>海克斯／裝備</span></div>`;

type ItemNames = Readonly<Record<number, string>>;

function itemIconsHtml(items: number[], names: ItemNames): string {
  return items.slice(0, 7).map((id) => {
    const name = names[id];
    const title = name ? ` title="${escapeHtml(name)}"` : "";
    return `<img src="${escapeHtml(itemIconUrl(id))}" data-n="${escapeHtml(name || "裝")}" alt="" loading="lazy"${title}>`;
  }).join("");
}

function playerRowHtml(
  p: PlayerStats,
  maxDamage: number,
  nameOf: (id: number) => string,
  itemNames: ItemNames,
): string {
  const bar = maxDamage > 0 ? Math.round((p.damageToChampions / maxDamage) * 100) : 0;
  const champName = nameOf(p.championId);
  const name = p.name || champName;
  const tagAt = p.name.lastIndexOf("#");
  const displayName = tagAt > 0
    ? `${escapeHtml(name.slice(0, tagAt))}<span class="riot-tag">${escapeHtml(name.slice(tagAt))}</span>`
    : escapeHtml(name);
  const items = itemIconsHtml(p.items, itemNames);
  const emptySlots = `<span class="item-empty" aria-hidden="true"></span>`.repeat(Math.max(0, 7 - p.items.length));
  const cls = p.isMe ? "pl me" : "pl";
  return `<div class="${cls}">
    <span class="champ-cell"><img class="champ-ic" src="${escapeHtml(ICON(p.championId))}" data-n="${escapeHtml(champName)}" alt="" loading="lazy"><span class="lv-badge" aria-label="等級 ${p.level}">${p.level}</span></span>
    <span class="nm" title="${escapeHtml(name)}">${displayName}</span>
    <span class="kda">${p.kills}/${p.deaths}/${p.assists}</span>
    <span class="dmg"><span class="n">${formatK(p.damageToChampions)}</span><span class="bar"><i style="width:${bar}%"></i></span></span>
    <span class="taken">${formatK(p.damageTaken)}</span><span class="gold">${formatK(p.gold)}</span>
    <span class="build"><span class="augs">${augmentIconsHtml(p.augments)}</span><span class="items">${items}${emptySlots}</span></span>
  </div>`;
}

/** One team table; the title carries the result and the team totals. */
function teamBlockHtml(
  title: string,
  players: PlayerStats[],
  maxDamage: number,
  nameOf: (id: number) => string,
  itemNames: ItemNames,
): string {
  const kills = players.reduce((sum, p) => sum + p.kills, 0);
  const gold = players.reduce((sum, p) => sum + p.gold, 0);
  const win = players.some((p) => p.win);
  const rows = players.map((p) => playerRowHtml(p, maxDamage, nameOf, itemNames)).join("");
  return `<div class="team"><div class="team-hd"><b>${escapeHtml(title)}</b> · <span class="res ${win ? "win" : "loss"}">${win ? "勝" : "敗"}</span> · 擊殺 ${kills} · 金錢 ${formatK(gold)}</div>${tableHeadHtml}${rows}</div>`;
}

/** isMe's team first (我方/敵方); without isMe the lower team id first (藍方/紅方). */
function teamBlocks(players: PlayerStats[]): { title: string; players: PlayerStats[] }[] {
  const ids = [...new Set(players.map((p) => p.teamId))].sort((a, b) => a - b);
  const ofTeam = (id: number) => players.filter((p) => p.teamId === id);
  const me = players.find((p) => p.isMe);
  if (!me) return ids.map((id) => ({ title: id === 100 ? "藍方" : "紅方", players: ofTeam(id) }));
  return [
    { title: "我方", players: ofTeam(me.teamId) },
    ...ids.filter((id) => id !== me.teamId).map((id) => ({ title: "敵方", players: ofTeam(id) })),
  ];
}

/** The three compare rows the card shows. */
const compareRows: { key: CompareKey; label: string }[] = [
  { key: "damageToChampions", label: "傷害" },
  { key: "damageTaken", label: "承受" },
  { key: "gold", label: "金錢" },
];

/** Label | bar against the team max with the team average ticked | my value | my rank. */
function compareRowHtml(detail: GameDetail, key: CompareKey, label: string, size: number): string {
  const c = teamCompare(detail, key);
  const pct = (v: number) => (c.max > 0 ? Math.round((v / c.max) * 100) : 0);
  const avgTip = `隊上平均 ${formatK(c.avg)}`;
  return `<div class="me-cmp"><span class="k">${label}</span><span class="trk" title="${escapeHtml(avgTip)}"><i class="fill" style="width:${pct(c.mine)}%"></i><i class="avg" style="left:${pct(c.avg)}%" title="${escapeHtml(avgTip)}"></i></span><span class="v">${escapeHtml(formatK(c.mine))}</span><span class="rk">第 ${c.rank} / ${size}</span></div>`;
}

/** Personal summary above the tables: champion art, KDA, ranks and picks. */
function personalCardHtml(
  r: MatchRecord,
  detail: GameDetail,
  me: PlayerStats,
  nameOf: (id: number) => string,
  itemNames: ItemNames,
): string {
  const team = teamOf(detail, me);
  const res = me.win ? "win" : "loss";
  const highlight = personalHighlight(detail);
  const champName = nameOf(me.championId);
  const augs = augmentIconsHtml(me.augments);
  const items = itemIconsHtml(me.items, itemNames);
  const iconGroups = [
    augs ? `<span class="me-icon-group me-augs">${augs}</span>` : "",
    items ? `<span class="me-icon-group me-items">${items}</span>` : "",
  ]
    .filter(Boolean)
    .join(`<span class="me-icon-sep" aria-hidden="true"></span>`);
  const rows = compareRows.map((c) => compareRowHtml(detail, c.key, c.label, team.length)).join("");
  const line = [
    `<span class="res ${res}">${me.win ? "勝" : "敗"}</span>`,
    escapeHtml(queueModeLabel(r.queueId)),
    formatDuration(detail.durationSec),
    escapeHtml(champName),
  ].join(" · ");
  return `<div class="me-card ${res}"><img class="me-art" src="${escapeHtml(loadScreenUrl(me.championId))}" data-n="${escapeHtml(champName)}" alt=""><div class="me-body"><div class="me-line">${line}</div><div class="me-kda"><b>${me.kills} / ${me.deaths} / ${me.assists}</b><span>傷害佔 ${damageShare(me, team)}%</span></div>${highlight ? `<div class="me-hl">${escapeHtml(highlight)}</div>` : ""}<div class="me-cmps">${rows}</div><div class="me-icons">${iconGroups}</div></div></div>`;
}

/** One muted line naming the ranking save the game was played with; "" for older records. */
function rankingSaveNoteHtml(r: MatchRecord): string {
  return r.rankingSave ? `<div class="match-save">排序存檔：${escapeHtml(r.rankingSave)}</div>` : "";
}

/** Body of one `<details class="match">`: the log alone, or the two tables plus the folded log. */
function matchBodyHtml(r: MatchRecord, nameOf: (id: number) => string, itemNames: ItemNames): string {
  const log = `<div class="log">${logLinesHtml(r.log)}</div>`;
  const detail = r.detail;
  const players = detail?.players ?? [];
  if (!detail || !players.length) {
    const note = r.result === "notPlayed" ? "" : `<div class="card-desc">用戶端已沒有這場的詳細資料。</div>`;
    return `${note}${rankingSaveNoteHtml(r)}${log}`;
  }
  const me = players.find((p) => p.isMe);
  const card = me ? personalCardHtml(r, detail, me, nameOf, itemNames) : "";
  const maxDamage = Math.max(...players.map((p) => p.damageToChampions));
  const teams = teamBlocks(players)
    .map((t) => teamBlockHtml(t.title, t.players, maxDamage, nameOf, itemNames))
    .join("");
  return `${card}<div class="match-dur">遊戲時間 <b>${formatDuration(detail.durationSec)}</b></div>${teams}${rankingSaveNoteHtml(r)}<details class="match-log"><summary>App 做了什麼（${r.log.length} 行）</summary>${log}</details>`;
}

/** Column header row above the collapsed match list; matches `.match > summary`'s grid tracks. */
const matchListHeadHtml = `<div class="match-list-hd" aria-hidden="true"><span class="chev"></span><span class="t">時間</span><span class="mode">模式</span><span class="champ">英雄</span><span class="kda">KDA</span><span class="dmg">傷害</span><span class="gold">金錢</span><span class="augs">海克斯</span><span class="res">勝負</span><span class="acts">App 動作</span></div>`;
const emptyMatchListHtml = `<div class="card-desc">還沒有對戰紀錄。打完一場 ARAM 或 Mayhem 後會出現在這裡。</div>`;

function matchCardContentsHtml(r: MatchRecord, nameOf: (id: number) => string, itemNames: ItemNames): string {
  const res = resultLabel(r.result);
  const champ = r.championId == null ? "—" : nameOf(r.championId);
  const me = r.detail?.players.find((p) => p.isMe);
  const kda = me ? `${me.kills}/${me.deaths}/${me.assists}` : "—";
  const dmg = me ? formatK(me.damageToChampions) : "—";
  const gold = me ? formatK(me.gold) : "—";
  const augs = me ? augmentIconsHtml(me.augments) : "";
  return `<summary><span class="chev" aria-hidden="true">▸</span><span class="t">${escapeHtml(formatMatchTime(r.date, r.time))}</span><span class="mode">${escapeHtml(queueModeLabel(r.queueId))}</span><span class="champ">${escapeHtml(champ)}</span><span class="kda">${kda}</span><span class="dmg">${dmg}</span><span class="gold">${gold}</span><span class="augs">${augs}</span><span class="res ${res.cls}">${escapeHtml(res.text)}</span><span class="acts">${escapeHtml(actionsText(r.actions))}</span></summary>${matchBodyHtml(r, nameOf, itemNames)}`;
}

/** One line per game, newest first and opened; the record's own log lines expand below it. */
export function matchListHtml(records: MatchRecord[], nameOf: (id: number) => string, itemNames: ItemNames = {}): string {
  if (!records.length) return emptyMatchListHtml;
  const items = [...records]
    .reverse()
    .map((r, i) => `<details class="match"${i === 0 ? " open" : ""}>${matchCardContentsHtml(r, nameOf, itemNames)}</details>`)
    .join("");
  return `${matchListHeadHtml}${items}`;
}

/* ---------- 紀錄 page wiring ---------- */

/** Profile name first, then the builtin list, then the raw id. */
function championName(id: number): string {
  const profile = state.profileList.find((p) => p.id === id);
  if (profile?.n) return profile.n;
  const builtin = BUILTIN_CHAMPIONS.find((c) => c.id === id);
  if (builtin) return builtin.n;
  return `ID:${id}`;
}

/* ---------- 英雄戰績 view ---------- */

const statColumns: { key: StatSortKey; label: string; cls: string }[] = [
  { key: "games", label: "場數", cls: "num" },
  { key: "winRate", label: "勝率", cls: "num" },
  { key: "kda", label: "KDA", cls: "num" },
  { key: "damageShare", label: "傷害佔比", cls: "num" },
  { key: "topDamage", label: "輸出第一", cls: "num" },
  { key: "last", label: "最近一場", cls: "t" },
];

/** `2026-11-30 20:31:07` -> `11/30`. */
function shortDate(when: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(when);
  return m ? `${m[1]}/${m[2]}` : "—";
}

/** The sortable per-champion table; a row's `data-champ` filters the 對戰 list to that champion. */
export function championStatsHtml(
  stats: ChampionStat[],
  sort: { key: StatSortKey; desc: boolean },
  nameOf: (id: number) => string,
  scopeText: string,
  /** Shown above the table (or alone when there is none), e.g. games no account has claimed yet. */
  note = ""
): string {
  const noteHtml = note ? `<div class="card-desc cs-note">${escapeHtml(note)}</div>` : "";
  if (!stats.length) {
    return (
      noteHtml ||
      `<div class="card-desc">還沒有分出勝負的對戰紀錄。打完幾場 ARAM 或 Mayhem 後，這裡會列出每隻英雄的勝率、KDA 與傷害佔比。</div>`
    );
  }
  const total = stats.reduce((n, s) => n + s.games, 0);
  const wins = stats.reduce((n, s) => n + s.wins, 0);
  const head = statColumns
    .map((c) => {
      const on = c.key === sort.key;
      const arrow = on ? (sort.desc ? " ▾" : " ▴") : "";
      return `<button class="${c.cls}${on ? " on" : ""}" data-sort="${c.key}">${c.label}${arrow}</button>`;
    })
    .join("");
  const rows = sortStats(stats, sort.key, sort.desc)
    .map((s) => {
      const kda = kdaRatio(s);
      const share = avgDamageShare(s);
      const low = s.games < MIN_SAMPLE ? " low" : "";
      const wr = Math.round(winRate(s) * 100);
      return `<div class="cs-row${low}" data-champ="${s.championId}" role="button" tabindex="0" title="只看這隻的對戰"><span class="champ">${escapeHtml(
        nameOf(s.championId)
      )}</span><span class="num">${s.games}</span><span class="num wr${wr >= 50 ? " up" : " down"}">${wr}%</span><span class="num">${
        kda == null ? "—" : kda.toFixed(2)
      }</span><span class="num">${share == null ? "—" : `${Math.round(share)}%`}</span><span class="num">${
        s.detailGames ? s.topDamage : "—"
      }</span><span class="t">${shortDate(s.last)}</span></div>`;
    })
    .join("");
  return `<div class="card-desc cs-scope">${escapeHtml(scopeText)} · ${total} 場 ${wins} 勝（${Math.round(
    (100 * wins) / total
  )}%）· 少於 ${MIN_SAMPLE} 場的灰色顯示 · 點一列只看那隻的對戰</div>${noteHtml}<div class="cs-table"><div class="cs-hd"><span class="champ">英雄</span>${head}</div>${rows}</div>`;
}

/* ---------- 紀錄 page wiring (state) ---------- */

let lastRecords: MatchRecord[] = [];
let lastItemNames: ItemNames = {};
let recordsSnapshot: string | undefined;
let itemNamesSnapshot: string | undefined;
let matchesLoading = false;
let matchesReloadRequested = false;
/** Champion the 對戰 list is narrowed to from 英雄戰績; null shows every game. */
let champFilter: number | null = null;
let statSort: { key: StatSortKey; desc: boolean } = { key: "games", desc: true };
let onStatsChanged: () => void = () => {};
interface MatchCard {
  element: HTMLDetailsElement;
  html: string;
  recordSnapshot: string;
  itemNames: ItemNames;
}

let matchCards = new Map<string, MatchCard>();
let renderedChampFilter: number | null = null;
let matchListHeadingHtml = "";
let matchListHeading: Element[] = [];
/** Card of the newest game shown, the one opened on its own. */
let newestCard: HTMLDetailsElement | null = null;
/** Cards the user opened or folded during this visit of the page; a new game leaves them alone. */
let touchedCards = new WeakSet<HTMLDetailsElement>();

/**
 * Whether a match card is open after a refresh. A new card (or a fresh list) opens only if it is the newest;
 * when a newer game arrives, the card that was newest folds back unless the user toggled it; every other
 * card keeps the user's choice.
 */
export function matchCardOpen(card: {
  isNewest: boolean;
  fresh: boolean;
  wasOpen: boolean;
  wasNewest: boolean;
  touched: boolean;
}): boolean {
  if (card.fresh) return card.isNewest;
  if (card.isNewest && !card.wasNewest) return true;
  if (card.wasNewest && !card.isNewest && !card.touched) return false;
  return card.wasOpen;
}

/** Back to the default: only the newest game open. Runs whenever the 紀錄 page is opened. */
function foldToNewest() {
  touchedCards = new WeakSet();
  for (const { element } of matchCards.values()) {
    const open = element === newestCard;
    if (element.open !== open) element.open = open;
  }
}

function renderMatchListHeading(box: HTMLElement, html: string) {
  if (html === matchListHeadingHtml) return;
  const template = document.createElement("template");
  template.innerHTML = html;
  matchListHeading.forEach((element) => element.remove());
  matchListHeading = [...template.content.children];
  box.prepend(template.content);
  matchListHeadingHtml = html;
}

function renderMatchList() {
  const box = document.getElementById("matchList");
  if (!box) return;
  // The same games the stats row counts, so the two numbers always match.
  const shown = champFilter == null ? lastRecords : championGames(lastRecords, state.activePuuid, champFilter);
  const scope = state.activePuuid ? "目前帳號" : "全部帳號";
  const filter = champFilter == null ? "" : `<div class="match-filter"><span>只看 ${escapeHtml(championName(champFilter))} 在${scope}分出勝負的 ${
    shown.length
  } 場</span><button class="btn" data-clear-filter>顯示全部</button></div>`;
  renderMatchListHeading(box, filter + (shown.length ? matchListHeadHtml : emptyMatchListHtml));

  // Retain the details nodes so a refresh cannot restart an unchanged card's animation or reset its disclosure state.
  const nextCards = new Map<string, MatchCard>();
  const occurrences = new Map<string, number>();
  let nextNewest: HTMLDetailsElement | null = null;
  for (const [index, record] of shown.entries()) {
    const identity = JSON.stringify([record.date, record.time, record.gameId]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    const key = `${identity}:${occurrence}`;
    const current = matchCards.get(key);
    const element = current?.element ?? document.createElement("details");
    if (!current) element.className = "match";
    const isNewest = index === shown.length - 1;
    if (isNewest) nextNewest = element;
    const open = matchCardOpen({
      isNewest,
      fresh: !current || renderedChampFilter !== champFilter,
      wasOpen: element.open,
      wasNewest: element === newestCard,
      touched: touchedCards.has(element),
    });
    if (element.open !== open) element.open = open;

    const recordSnapshot = JSON.stringify(record);
    if (current?.recordSnapshot === recordSnapshot && current.itemNames === lastItemNames) {
      nextCards.set(key, current);
      continue;
    }
    const html = matchCardContentsHtml(record, championName, lastItemNames);
    if (current?.html !== html) {
      const logWasOpen = element.querySelector(".match-log[open]") !== null;
      element.innerHTML = html;
      if (logWasOpen) element.querySelector(".match-log")?.setAttribute("open", "");
    }
    nextCards.set(key, { element, html, recordSnapshot, itemNames: lastItemNames });
  }
  for (const [key, card] of matchCards) {
    if (!nextCards.has(key)) card.element.remove();
  }
  let nextSibling = matchListHeading[matchListHeading.length - 1]?.nextElementSibling ?? null;
  for (const { element } of [...nextCards.values()].reverse()) {
    if (element === nextSibling) nextSibling = nextSibling.nextElementSibling;
    else box.insertBefore(element, nextSibling);
  }
  matchCards = nextCards;
  newestCard = nextNewest;
  renderedChampFilter = champFilter;
}

function renderChampionStats() {
  const box = document.getElementById("champStatsList");
  if (!box) return;
  const scope = state.activePuuid ? "目前登入的帳號" : "全部帳號（用戶端未連線）";
  const unowned = state.activePuuid ? unownedGames(lastRecords) : 0;
  const note = unowned
    ? `另有 ${unowned} 場 0.5 版以前的對戰還分不出是哪個帳號打的，沒算進來；登入打那場的帳號、用戶端開著時打開這頁會自動歸類。`
    : "";
  box.innerHTML = championStatsHtml([...state.championStats.values()], statSort, championName, scope, note);
}

/** Recompute this account's per-champion stats from the loaded records and redraw what shows them. */
export function refreshChampionStats() {
  const mine = recordsForAccount(lastRecords, state.activePuuid);
  state.championStats = new Map(aggregateByChampion(mine).map((s) => [s.championId, s]));
  renderChampionStats();
  onStatsChanged();
}

async function loadMatches() {
  if (matchesLoading) {
    matchesReloadRequested = true;
    return;
  }
  matchesLoading = true;
  try {
    const [records, itemNames] = await Promise.all([
      invoke<MatchRecord[]>("get_match_history"),
      invoke<ItemNames>("get_match_item_names").catch(() => lastItemNames),
    ]);
    const nextRecords = JSON.stringify(records);
    const nextItemNames = JSON.stringify(itemNames);
    const recordsChanged = recordsSnapshot !== nextRecords;
    if (recordsChanged || itemNamesSnapshot !== nextItemNames) {
      if (recordsChanged) lastRecords = records;
      if (itemNamesSnapshot !== nextItemNames) lastItemNames = itemNames;
      recordsSnapshot = nextRecords;
      itemNamesSnapshot = nextItemNames;
      renderMatchList();
      if (recordsChanged) refreshChampionStats();
    }
  } catch (err) {
    const box = document.getElementById("matchList");
    if (box && recordsSnapshot === undefined) {
      renderMatchListHeading(box, `<div class="card-desc">讀不到對戰紀錄：${escapeHtml(String(err))}</div>`);
    }
  } finally {
    matchesLoading = false;
    if (matchesReloadRequested) {
      matchesReloadRequested = false;
      void loadMatches();
    }
  }
}

export type LogView = "matches" | "champs" | "exec";

function viewOf(v: string | undefined): LogView {
  return v === "exec" ? "exec" : v === "champs" ? "champs" : "matches";
}

/** The log filter only applies to the 執行紀錄 view, so it is hidden with the other two. */
function showView(view: LogView) {
  const show = (id: string, visible: boolean) => {
    const el = document.getElementById(id);
    if (el) el.style.display = visible ? "" : "none";
  };
  show("matchView", view === "matches");
  show("champStatsView", view === "champs");
  show("execView", view === "exec");
  show("logFilter", view === "exec");
}

/** Switches the 紀錄 page between 對戰, 英雄戰績 and 執行紀錄, keeping the segmented toggle in sync. */
export function setLogView(view: LogView): void {
  const seg = document.getElementById("logView");
  seg?.querySelectorAll("button").forEach((b) => {
    b.classList.toggle("on", viewOf(b.dataset.v) === view);
  });
  showView(view);
}

/**
 * Registers the 對戰 / 英雄戰績 / 執行紀錄 switch and the first load; called from main.ts.
 * `statsChanged` runs whenever the per-champion stats change (optional hook; the
 * hero page stopped showing them, so main.ts passes none).
 */
export function initMatchHistory(statsChanged: () => void = () => {}) {
  onStatsChanged = statsChanged;
  setLogView("matches"); // the page opens on 對戰, so the log filter starts hidden
  const seg = document.getElementById("logView");
  seg?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest("button");
    if (!btn || !seg.contains(btn)) return;
    const view = viewOf(btn.dataset.v);
    setLogView(view);
    if (view !== "exec") void loadMatches();
  });

  const statsList = document.getElementById("champStatsList");
  statsList?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const sortBtn = target.closest<HTMLElement>("[data-sort]");
    if (sortBtn) {
      const key = sortBtn.dataset.sort as StatSortKey;
      // Same column flips the direction; a new column starts high to low.
      statSort = statSort.key === key ? { key, desc: !statSort.desc } : { key, desc: true };
      renderChampionStats();
      return;
    }
    const row = target.closest<HTMLElement>("[data-champ]");
    if (row) {
      champFilter = Number(row.dataset.champ);
      renderMatchList();
      setLogView("matches");
    }
  });
  statsList?.addEventListener("keydown", (e) => {
    if (isImeKey(e)) return;
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-champ]");
    if (row && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      row.click();
    }
  });
  document.getElementById("matchList")?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("[data-clear-filter]")) {
      champFilter = null;
      renderMatchList();
      return;
    }
    // A click (or Enter/Space) on a card's own summary is the user choosing that card's state.
    const card = target.closest("summary")?.parentElement;
    if (card instanceof HTMLDetailsElement && card.classList.contains("match")) touchedCards.add(card);
  });

  // The nav item and the overview's 查看完整紀錄 link both open this page.
  document.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    const trigger = target?.closest<HTMLElement>('[data-go="log"]');
    if (!trigger) return;
    foldToNewest();
    const requested = trigger.dataset.logView;
    if (requested === "exec" || requested === "matches" || requested === "champs") {
      setLogView(requested);
    }
    if (requested !== "exec") {
      void loadMatches();
    }
  });

  // A record lands at EndOfGame and its detail ~10 s later, while the player
  // heads back to the lobby: reload only when the page is on screen. Opening
  // the page loads anyway (the nav handler above).
  listen("match-history-updated", () => {
    if (document.getElementById("p-log")?.classList.contains("on")) void loadMatches();
  }).catch(() => {});
  void loadMatches();
}
