// Champion tiers, flags and score math. Pure data, no DOM and no tauri.

import { BUILTIN_CHAMPIONS } from "./champions";
import type { ChampionMasteryItem, TierChampion } from "./types";

/* ---------- Champions & Tiers Data ---------- */

export const UNRANKED_BASELINE_SCORE = 40;

export function createDefaultRoster(): TierChampion[] {
  return BUILTIN_CHAMPIONS.map((c) => ({ id: c.id, n: c.n, t: "未分類", f: "" }));
}

export function ensureAllBuiltinChampions(target: TierChampion[]) {
  const byId = new Map(target.map((c) => [c.id, c]));
  for (const item of BUILTIN_CHAMPIONS) {
    if (!byId.has(item.id)) {
      const fresh: TierChampion = { id: item.id, n: item.n, t: "未分類", f: "" };
      target.push(fresh);
      byId.set(item.id, fresh);
    }
  }
}

export const TIERS: [string, number | null, number | null][] = [
  ["本命", 100, 90],
  ["愛角", 89, 75],
  ["順手", 74, 60],
  ["勉強", 59, 40],
  ["封印", 39, 10],
  ["未分類", null, null],
];
export const TIER_NAMES = TIERS.map(([t]) => t);
export const FLAGS = ["", "lock", "give", "nograb"];
/** SVG symbol ids in index.html's sprite. */
export const FLAG_ICON: Record<string, string> = { lock: "i-lock", give: "i-swap", nograb: "i-ban" };
export const FLAG_NAME: Record<string, string> = { lock: "不換出", give: "隨時可換", nograb: "不搶" };

export function calculateScores(list: TierChampion[]): Record<number, number | null> {
  const out: Record<number, number | null> = {};
  TIERS.forEach(([t, hi, lo]) => {
    const members = list.filter((c) => c.t === t);
    members.forEach((c, i) => {
      out[c.id] =
        hi == null || lo == null ? null : Math.round(hi - (hi - lo) * (members.length > 1 ? i / (members.length - 1) : 0));
    });
  });
  return out;
}

export const TIER_ORDER = ["本命", "愛角", "順手", "勉強", "封印", "未分類"];

/** Class of a tier's colour dot (`.tdot.t1` … `.t5`); 未分類 has an outline dot. */
export const TIER_CLASS: Record<string, string> = { 本命: "t1", 愛角: "t2", 順手: "t3", 勉強: "t4", 封印: "t5", 未分類: "" };

/** Score range of a tier as a hint ("90–100 分"); empty for 未分類. */
export function tierRangeText(tier: string): string {
  const row = TIERS.find(([t]) => t === tier);
  return row && row[1] != null && row[2] != null ? `${row[2]}–${row[1]} 分` : "";
}

/**
 * Where a champion joining `targetTier` goes in the list: after the tier's last
 * member, or (empty tier) in front of the first champion of a later tier.
 */
export function findTierInsertIndex(list: TierChampion[], targetTier: string): number {
  const lastInTier = list.map((c) => c.t).lastIndexOf(targetTier);
  if (lastInTier >= 0) return lastInTier + 1;
  const targetIdx = TIER_ORDER.indexOf(targetTier);
  if (targetIdx >= 0) {
    for (let i = targetIdx + 1; i < TIER_ORDER.length; i++) {
      const firstInNext = list.findIndex((c) => c.t === TIER_ORDER[i]);
      if (firstInNext >= 0) return firstInNext;
    }
  }
  return list.length;
}

export interface MasterySeed {
  /** The roster in its new order: played champions by mastery, then 封印, then 未分類 by name. */
  list: TierChampion[];
  played: number;
  counts: { 本命: number; 愛角: number; 順手: number };
  unplayed: number;
}

/**
 * First ranking from account mastery: champions with points split into 本命 /
 * 愛角 / 順手 / 勉強 by rank, the rest go to 未分類, 封印 stays sealed. Tiers
 * are set on the champion objects; the weights (elo / matches) are not touched.
 */
export function seedTiersFromMastery(roster: TierChampion[], mastery: ChampionMasteryItem[]): MasterySeed {
  const byId = new Map<number, ChampionMasteryItem>();
  for (const m of mastery) if (m.championId > 0 && m.championId < 10000) byId.set(m.championId, m);
  const points = (c: TierChampion) => byId.get(c.id)?.championPoints ?? 0;
  const played = roster
    .filter((c) => points(c) > 0 && c.t !== "封印")
    .sort((a, b) => {
      const ma = byId.get(a.id)!;
      const mb = byId.get(b.id)!;
      if (mb.championPoints !== ma.championPoints) return mb.championPoints - ma.championPoints;
      if (mb.championLevel !== ma.championLevel) return mb.championLevel - ma.championLevel;
      return mb.lastPlayTime - ma.lastPlayTime;
    });
  const total = played.length;
  const nTop = Math.min(15, Math.max(3, Math.round(total * 0.12)));
  const nFav = Math.min(25, Math.max(5, Math.round(total * 0.22)));
  const nComfy = Math.max(8, Math.round(total * 0.36));
  played.forEach((c, i) => {
    c.t = i < nTop ? "本命" : i < nTop + nFav ? "愛角" : i < nTop + nFav + nComfy ? "順手" : "勉強";
  });
  const unplayed = roster
    .filter((c) => points(c) <= 0 && c.t !== "封印")
    .sort((a, b) => a.n.localeCompare(b.n, "zh-Hant"));
  for (const c of unplayed) c.t = "未分類";
  const sealed = roster.filter((c) => c.t === "封印");
  return {
    list: [...played, ...sealed, ...unplayed],
    played: total,
    counts: {
      本命: Math.min(nTop, total),
      愛角: Math.min(nFav, Math.max(0, total - nTop)),
      順手: Math.min(nComfy, Math.max(0, total - nTop - nFav)),
    },
    unplayed: unplayed.length,
  };
}
