import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { BUILTIN_CHAMPIONS } from "./champions";
import { THUMB, augmentIconUrl, escapeHtml, itemIconUrl, loadScreenUrl } from "./html";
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
  /** Ids for the overview's player menu; details saved before version 3 have none of the four. */
  puuid?: string;
  summonerId?: number;
  gameName?: string;
  tagLine?: string;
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

/** My champion damage rank among everyone in the game; ties share the better rank, 0 without me. */
export function gameDamageRank(detail: GameDetail): number {
  const me = detail.players.find((p) => p.isMe);
  return me ? 1 + detail.players.filter((p) => p.damageToChampions > me.damageToChampions).length : 0;
}

/* ---------- expanded game detail ---------- */

/** Shared augment icons; each view controls their size in CSS. */
function augmentIconsHtml(augments: AugmentPick[]): string {
  return augments
    .slice(0, MAX_AUGMENTS)
    .map((a) => {
      const rarity = a.rarity ? ` aug-${a.rarity}` : "";
      const label = a.name.trim() || `#${a.id}`;
      return `<img class="aug${rarity}" src="${escapeHtml(augmentIconUrl(a.id))}" data-n="${escapeHtml(label)}" alt="" loading="lazy" decoding="async" title="${escapeHtml(label)}">`;
    })
    .join("");
}

/** The most augment icons one player shows; the build column is sized for this many. */
const MAX_AUGMENTS = 6;
const ITEM_SLOTS = 7;

/** Augment columns the team tables of one game need (`--augs` in styles.css). */
export const augmentColumns = (players: PlayerStats[]) => Math.min(MAX_AUGMENTS, Math.max(...players.map((p) => p.augments.length)));

type ItemNames = Readonly<Record<number, string>>;

function itemIconsHtml(items: number[], names: ItemNames): string {
  return items.slice(0, ITEM_SLOTS).map((id) => {
    const name = names[id];
    const title = name ? ` title="${escapeHtml(name)}"` : "";
    return `<img src="${escapeHtml(itemIconUrl(id))}" data-n="${escapeHtml(name || "裝")}" alt="" loading="lazy" decoding="async"${title}>`;
  }).join("");
}

function playerRowHtml(
  p: PlayerStats,
  maxDamage: number,
  nameOf: (id: number) => string,
  itemNames: ItemNames,
  attrs = "",
): string {
  const bar = maxDamage > 0 ? Math.round((p.damageToChampions / maxDamage) * 100) : 0;
  const champName = nameOf(p.championId);
  const name = p.name || champName;
  const tagAt = p.name.lastIndexOf("#");
  const displayName = tagAt > 0
    ? `${escapeHtml(name.slice(0, tagAt))}<span class="riot-tag">${escapeHtml(name.slice(tagAt))}</span>`
    : escapeHtml(name);
  const items = itemIconsHtml(p.items, itemNames);
  const emptySlots = `<span class="item-empty" aria-hidden="true"></span>`.repeat(Math.max(0, ITEM_SLOTS - p.items.length));
  const cls = p.isMe ? "prow me" : "prow";
  return `<div class="${cls}"${attrs}>
    <span class="champ-cell"><img class="champ-ic" src="${escapeHtml(THUMB(p.championId))}" data-n="${escapeHtml(champName)}" alt="" loading="lazy" decoding="async"><span class="lv-badge" aria-label="等級 ${p.level}">${p.level}</span></span>
    <span class="nm" title="${escapeHtml(name)}">${displayName}</span>
    <span class="num kda">${p.kills}/${p.deaths}/${p.assists}</span>
    <span class="dmg"><span class="num">${formatK(p.damageToChampions)}</span><span class="bar"><i style="width:${bar}%"></i></span></span>
    <span class="num taken">${formatK(p.damageTaken)}</span><span class="num gold">${formatK(p.gold)}</span>
    <span class="build"><span class="augs">${augmentIconsHtml(p.augments)}</span><span class="items">${items}${emptySlots}</span></span>
  </div>`;
}

/**
 * One team table. Its title row doubles as the column header and uses the player rows' grid, so both
 * tables (and every number in them) share one set of columns. `rowAttrs` adds attributes to each player row.
 */
export function teamBlockHtml(
  title: string,
  players: PlayerStats[],
  maxDamage: number,
  nameOf: (id: number) => string,
  itemNames: ItemNames,
  rowAttrs: (p: PlayerStats) => string = () => "",
): string {
  const kills = players.reduce((sum, p) => sum + p.kills, 0);
  const gold = players.reduce((sum, p) => sum + p.gold, 0);
  const win = players.some((p) => p.win);
  const rows = players.map((p) => playerRowHtml(p, maxDamage, nameOf, itemNames, rowAttrs(p))).join("");
  const head = `<div class="prow team-hd"><span class="tt"><b>${escapeHtml(title)}</b> <span class="res ${win ? "win" : "loss"}">${win ? "勝" : "敗"}</span> · ${kills} 殺 · ${formatK(gold)} 金</span><span class="num kda">KDA</span><span class="num dmg">傷害</span><span class="num taken">承受</span><span class="num gold">金錢</span><span class="build">海克斯・裝備</span></div>`;
  return `<div class="team">${head}${rows}</div>`;
}

/** isMe's team first (我方/敵方); without isMe the lower team id first (藍方/紅方). */
export function teamBlocks(players: PlayerStats[]): { title: string; players: PlayerStats[] }[] {
  const ids = [...new Set(players.map((p) => p.teamId))].sort((a, b) => a - b);
  const ofTeam = (id: number) => players.filter((p) => p.teamId === id);
  const me = players.find((p) => p.isMe);
  if (!me) return ids.map((id) => ({ title: id === 100 ? "藍方" : "紅方", players: ofTeam(id) }));
  return [
    { title: "我方", players: ofTeam(me.teamId) },
    ...ids.filter((id) => id !== me.teamId).map((id) => ({ title: "敵方", players: ofTeam(id) })),
  ];
}

/** The three compare rows the personal block shows. */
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
  return `<div class="me-cmp"><span class="k">${label}</span><span class="trk" title="${escapeHtml(avgTip)}"><i class="fill" style="width:${pct(c.mine)}%"></i><i class="avg" style="left:${pct(c.avg)}%" title="${escapeHtml(avgTip)}"></i></span><span class="v">${escapeHtml(formatK(c.mine))}</span><span class="rk" title="隊上第 ${c.rank} 名，共 ${size} 人">${c.rank} / ${size}</span></div>`;
}

/**
 * Personal block above the tables: a narrow art strip, the big KDA, the highlight, the bars and my picks.
 * `extra` is for the overview, which has no row above the block to say what game it is.
 */
export function personalCardHtml(
  detail: GameDetail,
  me: PlayerStats,
  nameOf: (id: number) => string,
  itemNames: ItemNames,
  /** `line` is markup, `note` is plain text beside the KDA. */
  extra: { line?: string; note?: string } = {},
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
  return `<div class="me-card ${res}"><img class="me-art" src="${escapeHtml(loadScreenUrl(me.championId))}" data-n="${escapeHtml(champName)}" alt="" decoding="async"><div class="me-body">${extra.line ? `<div class="me-line">${extra.line}</div>` : ""}<div class="me-kda"><b>${me.kills} / ${me.deaths} / ${me.assists}</b><span>傷害佔 ${damageShare(me, team)}%</span>${extra.note ? `<span>${escapeHtml(extra.note)}</span>` : ""}</div>${highlight ? `<div class="me-hl">${escapeHtml(highlight)}</div>` : ""}<div class="me-cmps">${rows}</div>${iconGroups ? `<div class="me-icons">${iconGroups}</div>` : ""}</div></div>`;
}

/**
 * The muted line at the bottom of an open game: duration, the ranking save it was played with, and the
 * button that shows the app's log. Older records have no save name, and games without stats show their
 * log directly, so any part may be missing.
 */
function matchFootHtml(r: MatchRecord, durationSec: number | null, logButton: boolean): string {
  const parts = [
    durationSec == null ? "" : `<span>遊戲時間 ${formatDuration(durationSec)}</span>`,
    r.rankingSave ? `<span class="match-save">排序存檔：${escapeHtml(r.rankingSave)}</span>` : "",
    logButton
      ? `<button type="button" class="mlog-btn" data-mlog aria-expanded="false">App 做了什麼<svg class="ic" aria-hidden="true"><use href="#i-chev"/></svg></button>`
      : "",
  ].filter(Boolean);
  return parts.length ? `<div class="mfoot">${parts.join("")}</div>` : "";
}

/**
 * Everything under an open game's row. Built only when the row opens (see `syncCardBody`), so a long
 * list of folded games costs one row each.
 */
export function matchDetailHtml(r: MatchRecord, nameOf: (id: number) => string, itemNames: ItemNames = {}): string {
  const log = logLinesHtml(r.log);
  const detail = r.detail;
  const players = detail?.players ?? [];
  if (!detail || !players.length) {
    const note = r.result === "notPlayed" ? "" : `<div class="card-desc mnote">用戶端已沒有這場的詳細資料。</div>`;
    return `<div class="mdetail">${note}${matchFootHtml(r, null, false)}<div class="log mlog">${log}</div></div>`;
  }
  const me = players.find((p) => p.isMe);
  const card = me ? personalCardHtml(detail, me, nameOf, itemNames) : "";
  const maxDamage = Math.max(...players.map((p) => p.damageToChampions));
  const teams = teamBlocks(players)
    .map((t) => teamBlockHtml(t.title, t.players, maxDamage, nameOf, itemNames))
    .join("");
  return `<div class="mdetail">${card}<div class="teams" style="--augs:${augmentColumns(players)}">${teams}</div>${matchFootHtml(r, detail.durationSec, true)}<div class="log mlog" hidden>${log}</div></div>`;
}

/**
 * Column header above the folded rows. `.mhead` and `.mrow` share one `grid-template-columns`, and each header
 * cell carries the class of the row cell under it; numbers and their headers are right-aligned (`#p-log .num`).
 */
export const matchListHeadHtml = `<div class="mhead" aria-hidden="true"><span class="mchamp"></span><span class="num kda">KDA</span><span class="num dmg">傷害</span><span class="num pct">佔比</span><span class="acts">App 動作</span><span class="res"></span></div>`;
const emptyMatchListHtml = `<div class="card-desc">還沒有對戰紀錄。打完一場 ARAM 或 Mayhem 後會出現在這裡。</div>`;

/**
 * One folded game: avatar, champion, mode · time, then KDA, damage and its share (two columns, so the
 * numbers stay right-aligned whatever the percent's width), what the app did, and the result.
 */
export function matchRowHtml(r: MatchRecord, nameOf: (id: number) => string): string {
  const res = resultLabel(r.result);
  const champ = r.championId == null ? "—" : nameOf(r.championId);
  const detail = r.detail;
  const me = detail?.players.find((p) => p.isMe);
  const kda = me ? `${me.kills}/${me.deaths}/${me.assists}` : "—";
  const dmg = me ? formatK(me.damageToChampions) : "—";
  const share = me && detail ? `${damageShare(me, teamOf(detail, me))}%` : "";
  const avatar =
    r.championId == null
      ? `<span class="av ph" aria-hidden="true">?</span>`
      : `<img class="av" src="${escapeHtml(THUMB(r.championId))}" data-n="${escapeHtml(champ)}" alt="" loading="lazy" decoding="async">`;
  const when = `${escapeHtml(queueModeLabel(r.queueId))} · ${escapeHtml(formatMatchTime(r.date, r.time))}`;
  return `<summary class="mrow"><span class="mchamp">${avatar}<span class="mt"><b class="champ">${escapeHtml(champ)}</b><small>${when}</small></span></span><span class="num kda">${kda}</span><span class="num dmg">${dmg}</span><span class="num pct">${share}</span><span class="acts">${escapeHtml(actionsText(r.actions))}</span><span class="res ${res.cls}">${escapeHtml(res.text)}</span></summary>`;
}

/* ---------- 紀錄 page wiring ---------- */

/** Profile name first, then the builtin list, then the raw id. */
export function championName(id: number): string {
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
  { key: "last", label: "最近一場", cls: "num" },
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
      const few = s.games < MIN_SAMPLE;
      const wr = Math.round(winRate(s) * 100);
      const tip = few ? `只看這隻的對戰（不到 ${MIN_SAMPLE} 場，參考就好）` : "只看這隻的對戰";
      return `<div class="cs-row${few ? " low" : ""}" data-champ="${s.championId}" role="button" tabindex="0" title="${tip}"><span class="champ">${escapeHtml(
        nameOf(s.championId)
      )}</span><span class="num">${s.games}</span><span class="num wr${wr >= 50 ? " up" : " down"}">${wr}%</span><span class="num">${
        kda == null ? "—" : kda.toFixed(2)
      }</span><span class="num">${share == null ? "—" : `${Math.round(share)}%`}</span><span class="num">${
        s.detailGames ? s.topDamage : "—"
      }</span><span class="num">${shortDate(s.last)}</span></div>`;
    })
    .join("");
  return `<div class="card-desc cs-scope">${escapeHtml(scopeText)} · ${total} 場 ${wins} 勝（${Math.round(
    (100 * wins) / total
  )}%）</div>${noteHtml}<div class="cs-table"><div class="cs-hd"><span class="champ">英雄</span>${head}</div>${rows}</div>`;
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
let onMatchesChanged: () => void = () => {};
let loadFailed = false;

/** Games the list shows at first; 顯示更早的 adds this many more. */
const MATCH_PAGE = 20;
let matchLimit = MATCH_PAGE;
/** Open games build their detail only while the 紀錄 page is on screen; leaving it drops them. */
let logPageShown = false;

/** The records the page holds (oldest first, every account) and whether they have been read yet. */
export function loadedMatches(): { status: "loading" | "ready" | "error"; records: MatchRecord[]; itemNames: ItemNames } {
  const status = recordsSnapshot !== undefined ? "ready" : loadFailed ? "error" : "loading";
  return { status, records: lastRecords, itemNames: lastItemNames };
}

/** `changed` runs when the loaded records or item names change, a load fails, or another account logs in. */
export function watchMatches(changed: () => void) {
  onMatchesChanged = changed;
}

interface MatchCard {
  element: HTMLDetailsElement;
  record: MatchRecord;
  recordSnapshot: string;
  rowHtml: string;
  /** What the built detail shows; null while the card has none (folded, or the page is hidden). */
  body: { recordSnapshot: string; itemNames: ItemNames } | null;
}

let matchCards = new Map<string, MatchCard>();
const cardOfElement = new WeakMap<Element, MatchCard>();
let renderedChampFilter: number | null = null;
let matchListHeadingHtml = "";
let matchListHeading: Element[] = [];
let moreButton: HTMLButtonElement | null = null;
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

/** Shows or hides the app's log under an open game, keeping its button's state in step. */
function setMatchLogOpen(detail: Element, open: boolean) {
  detail.querySelector("[data-mlog]")?.setAttribute("aria-expanded", String(open));
  const log = detail.querySelector<HTMLElement>(".mlog");
  if (log) log.hidden = !open;
}

/**
 * Builds the detail of an open card (or rebuilds it when its record changed) and drops the detail of a
 * folded one. A rebuild keeps the log's open state and skips the entry animation.
 */
function syncCardBody(card: MatchCard) {
  const { element } = card;
  const current = element.querySelector(":scope > .mdetail");
  if (!element.open || !logPageShown) {
    current?.remove();
    card.body = null;
    return;
  }
  if (current && card.body?.recordSnapshot === card.recordSnapshot && card.body.itemNames === lastItemNames) return;
  const template = document.createElement("template");
  template.innerHTML = matchDetailHtml(card.record, championName, lastItemNames);
  const next = template.content.firstElementChild;
  if (!next) return;
  if (current) {
    next.classList.add("still");
    if (current.querySelector('[data-mlog][aria-expanded="true"]')) setMatchLogOpen(next, true);
    current.replaceWith(next);
  } else {
    element.append(next);
  }
  card.body = { recordSnapshot: card.recordSnapshot, itemNames: lastItemNames };
}

function setCardOpen(element: HTMLDetailsElement, open: boolean) {
  if (element.open !== open) element.open = open;
  const card = cardOfElement.get(element);
  if (card) syncCardBody(card);
}

/** Back to the default: the first page of games with only the newest open. Runs whenever the 紀錄 page opens. */
function foldToNewest() {
  touchedCards = new WeakSet();
  if (matchLimit !== MATCH_PAGE) {
    matchLimit = MATCH_PAGE;
    renderMatchList();
  }
  for (const { element } of matchCards.values()) setCardOpen(element, element === newestCard);
}

/** Leaving the 紀錄 page: every built detail goes, so its tables and icons stop holding memory. */
function releaseMatchDetails() {
  for (const card of matchCards.values()) syncCardBody(card);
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
  const all = champFilter == null ? lastRecords : championGames(lastRecords, state.activePuuid, champFilter);
  if (renderedChampFilter !== champFilter) matchLimit = MATCH_PAGE;
  const shown = all.slice(Math.max(0, all.length - matchLimit));
  const scope = state.activePuuid ? "目前帳號" : "全部帳號";
  const filter = champFilter == null ? "" : `<div class="match-filter"><span>只看 ${escapeHtml(championName(champFilter))} 在${scope}分出勝負的 ${
    all.length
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

    const recordSnapshot = recordSnapshotOf(record, current);
    const rowHtml = current?.recordSnapshot === recordSnapshot ? current.rowHtml : matchRowHtml(record, championName);
    if (current?.rowHtml !== rowHtml) {
      const template = document.createElement("template");
      template.innerHTML = rowHtml;
      const summary = element.querySelector(":scope > summary");
      if (summary) summary.replaceWith(template.content);
      else element.prepend(template.content);
    }
    const card: MatchCard = current ?? { element, record, recordSnapshot, rowHtml, body: null };
    Object.assign(card, { record, recordSnapshot, rowHtml });
    cardOfElement.set(element, card);
    syncCardBody(card);
    nextCards.set(key, card);
  }
  for (const [key, card] of matchCards) {
    if (!nextCards.has(key)) card.element.remove();
  }
  let nextSibling = matchListHeading[matchListHeading.length - 1]?.nextElementSibling ?? null;
  for (const { element } of [...nextCards.values()].reverse()) {
    if (element === nextSibling) nextSibling = nextSibling.nextElementSibling;
    else box.insertBefore(element, nextSibling);
  }
  const hidden = all.length - shown.length;
  if (hidden > 0) {
    moreButton ??= Object.assign(document.createElement("button"), { type: "button", className: "btn ghost mmore" });
    moreButton.textContent = `顯示更早的 ${Math.min(MATCH_PAGE, hidden)} 場`;
    box.append(moreButton);
  } else {
    moreButton?.remove();
  }
  matchCards = nextCards;
  newestCard = nextNewest;
  renderedChampFilter = champFilter;
}

/** A card's record as text, reusing the old text when the record object did not change. */
function recordSnapshotOf(record: MatchRecord, current: MatchCard | undefined): string {
  return current?.record === record ? current.recordSnapshot : JSON.stringify(record);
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
  // A list narrowed to one champion shows this account's games too.
  if (champFilter != null) renderMatchList();
  onStatsChanged();
  onMatchesChanged();
}

/** Open one game on the 對戰 view and scroll to it; the 紀錄 page itself must already be showing. */
export function revealMatch(gameId: number) {
  champFilter = null;
  // The game may sit further back than the first page of the list.
  const at = lastRecords.findIndex((r) => r.gameId === gameId);
  setLogView("matches");
  renderMatchList();
  if (at < 0) return;
  if (lastRecords.length - at > matchLimit) {
    matchLimit = lastRecords.length - at;
    renderMatchList();
  }
  const card = [...matchCards.values()].find((c) => c.record.gameId === gameId);
  if (!card) return;
  touchedCards.add(card.element);
  setCardOpen(card.element, true);
  card.element.scrollIntoView({ block: "start" });
  card.element.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
}

/** The records changed while nothing on screen shows them; they are read when something does. */
let matchesStale = false;

/** Whether the page on screen shows game records: 紀錄, or the overview's latest game. */
function recordsOnScreen(): boolean {
  return !document.hidden && ["p-log", "p-overview"].some((id) => document.getElementById(id)?.classList.contains("on"));
}

/** Read the records again if they changed off screen; the overview calls this before it relies on the newest one. */
export function refreshStaleMatches() {
  if (matchesStale) void loadMatches();
}

async function loadMatches() {
  if (matchesLoading) {
    matchesReloadRequested = true;
    return;
  }
  matchesLoading = true;
  matchesStale = false;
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
      else onMatchesChanged();
    }
  } catch (err) {
    const box = document.getElementById("matchList");
    if (box && recordsSnapshot === undefined) {
      renderMatchListHeading(box, `<div class="card-desc">讀不到對戰紀錄：${escapeHtml(String(err))}</div>`);
    }
    loadFailed = true;
    matchesStale = true; // the next page that shows records tries again
    onMatchesChanged();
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
  const matchList = document.getElementById("matchList");
  matchList?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("[data-clear-filter]")) {
      champFilter = null;
      renderMatchList();
      return;
    }
    if (target.closest(".mmore")) {
      matchLimit += MATCH_PAGE;
      renderMatchList();
      return;
    }
    const logBtn = target.closest("[data-mlog]");
    const detail = logBtn?.closest(".mdetail");
    if (logBtn && detail) {
      setMatchLogOpen(detail, logBtn.getAttribute("aria-expanded") !== "true");
      return;
    }
    // A click (or Enter/Space) on a card's own row is the user choosing that card's state. The card is
    // toggled here rather than by the browser so its detail exists before the next frame paints.
    const summary = target.closest("summary.mrow");
    const card = summary?.parentElement;
    if (card instanceof HTMLDetailsElement && card.classList.contains("match")) {
      e.preventDefault();
      touchedCards.add(card);
      setCardOpen(card, !card.open);
    }
  });
  // Anything else that opens a card (find-in-page, a refresh) still gets its detail built.
  matchList?.addEventListener(
    "toggle",
    (e) => {
      const card = cardOfElement.get(e.target as Element);
      if (card) syncCardBody(card);
    },
    true,
  );

  // The nav item and the overview's 查看完整紀錄 link both open this page; every other page drops the details.
  document.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    const trigger = target?.closest<HTMLElement>("[data-go]");
    if (!trigger) return;
    if (trigger.dataset.go !== "log") {
      if (logPageShown) {
        logPageShown = false;
        releaseMatchDetails();
      }
      if (trigger.dataset.go === "overview") refreshStaleMatches();
      return;
    }
    logPageShown = true;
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
  // heads back to the lobby: reload only when a page that shows records is on
  // screen. Otherwise opening one (the nav handler above) or bringing the
  // window back loads them.
  listen("match-history-updated", () => {
    if (recordsOnScreen()) void loadMatches();
    else matchesStale = true;
  }).catch(() => {});
  document.addEventListener("visibilitychange", () => {
    if (recordsOnScreen()) refreshStaleMatches();
  });
  void loadMatches();
}
