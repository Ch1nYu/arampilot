import type { MatchRecord, PlayerStats } from "./matchHistory";

/* Per-champion results from the local match history (`match-history.jsonl`). No outside data. */

/** Fewer games than this are shown greyed out: too few to read anything into. */
export const MIN_SAMPLE = 5;

export interface ChampionStat {
  championId: number;
  /** Won + lost games; dodges and unknown results are not counted. */
  games: number;
  wins: number;
  /** Games that also have per-game detail (KDA, damage). */
  detailGames: number;
  kills: number;
  deaths: number;
  assists: number;
  /** Sum of my share of the team's champion damage, in percent, over `detailGames`. */
  damageShareSum: number;
  /** Games where nobody on my team dealt more champion damage. */
  topDamage: number;
  /** `YYYY-MM-DD HH:MM:SS` of the latest game. */
  last: string;
}

function me(r: MatchRecord): PlayerStats | undefined {
  return r.detail?.players.find((p) => p.isMe);
}

/**
 * Games of one account: records tagged with its puuid. Records from before 0.5 have no puuid until
 * the backend tags them (`claim_records`, while that account is logged in); "me" in their detail is
 * whoever was logged in when it was fetched, so it cannot tell accounts apart and they are left out.
 * With no account known (client closed) every record counts.
 */
export function recordsForAccount(records: MatchRecord[], puuid: string | null | undefined): MatchRecord[] {
  if (!puuid) return records;
  return records.filter((r) => r.puuid === puuid);
}

/** Won or lost games no account has claimed yet; shown so they do not vanish silently. */
export function unownedGames(records: MatchRecord[]): number {
  return records.filter((r) => !r.puuid && (r.result === "win" || r.result === "loss")).length;
}

/** The champion I played: the record's own pick, else the detail's. */
export function recordChampion(r: MatchRecord): number | null {
  return r.championId ?? me(r)?.championId ?? null;
}

/**
 * The games one champion's stats row counts: this account's (see `recordsForAccount`) won or lost
 * games with that champion. The 對戰 list uses it when narrowed from 英雄戰績, so both show one number.
 */
export function championGames(records: MatchRecord[], puuid: string | null | undefined, championId: number): MatchRecord[] {
  return recordsForAccount(records, puuid).filter(
    (r) => (r.result === "win" || r.result === "loss") && recordChampion(r) === championId
  );
}

export function aggregateByChampion(records: MatchRecord[]): ChampionStat[] {
  const byId = new Map<number, ChampionStat>();
  for (const r of records) {
    if (r.result !== "win" && r.result !== "loss") continue;
    const id = recordChampion(r);
    if (id == null || id <= 0) continue;
    let s = byId.get(id);
    if (!s) {
      s = { championId: id, games: 0, wins: 0, detailGames: 0, kills: 0, deaths: 0, assists: 0, damageShareSum: 0, topDamage: 0, last: "" };
      byId.set(id, s);
    }
    s.games += 1;
    if (r.result === "win") s.wins += 1;
    const when = `${r.date} ${r.time}`;
    if (when > s.last) s.last = when;
    const mine = me(r);
    if (mine && r.detail) {
      const team = r.detail.players.filter((p) => p.teamId === mine.teamId);
      const total = team.reduce((sum, p) => sum + p.damageToChampions, 0);
      s.detailGames += 1;
      s.kills += mine.kills;
      s.deaths += mine.deaths;
      s.assists += mine.assists;
      s.damageShareSum += total > 0 ? (100 * mine.damageToChampions) / total : 0;
      if (team.every((p) => mine.damageToChampions >= p.damageToChampions)) s.topDamage += 1;
    }
  }
  return [...byId.values()];
}

export const winRate = (s: ChampionStat) => (s.games ? s.wins / s.games : 0);
/** (K + A) / D, with zero deaths read as one; null without detail. */
export const kdaRatio = (s: ChampionStat) => (s.detailGames ? (s.kills + s.assists) / Math.max(s.deaths, 1) : null);
export const avgDamageShare = (s: ChampionStat) => (s.detailGames ? s.damageShareSum / s.detailGames : null);

export type StatSortKey = "games" | "winRate" | "kda" | "damageShare" | "topDamage" | "last";

/** Sorted copy; ties fall back to more games, then the champion id, so the order is stable. */
export function sortStats(stats: ChampionStat[], key: StatSortKey, desc = true): ChampionStat[] {
  const value = (s: ChampionStat): number | string => {
    switch (key) {
      case "games":
        return s.games;
      case "winRate":
        return winRate(s);
      case "kda":
        return kdaRatio(s) ?? -1;
      case "damageShare":
        return avgDamageShare(s) ?? -1;
      case "topDamage":
        return s.topDamage;
      case "last":
        return s.last;
    }
  };
  const dir = desc ? -1 : 1;
  return [...stats].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    if (va !== vb) return va < vb ? -dir : dir;
    if (a.games !== b.games) return b.games - a.games;
    return a.championId - b.championId;
  });
}

/** `12 場 58%` for a hero card; `low` when the sample is too small to trust. */
export function statBadge(s: ChampionStat | undefined): { text: string; low: boolean } | null {
  if (!s || s.games === 0) return null;
  return { text: `${s.games} 場 ${Math.round(winRate(s) * 100)}%`, low: s.games < MIN_SAMPLE };
}
