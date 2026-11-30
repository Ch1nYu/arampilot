import { describe, expect, it } from "vitest";
import {
  aggregateByChampion,
  avgDamageShare,
  championGames,
  kdaRatio,
  recordsForAccount,
  sortStats,
  statBadge,
  unownedGames,
  winRate,
} from "./championStats";
import type { MatchRecord, PlayerStats } from "./matchHistory";

function player(p: Partial<PlayerStats>): PlayerStats {
  return {
    teamId: 100,
    win: true,
    isMe: false,
    name: "",
    championId: 1,
    level: 18,
    kills: 0,
    deaths: 0,
    assists: 0,
    damageToChampions: 0,
    damageTaken: 0,
    healing: 0,
    gold: 0,
    items: [],
    augments: [],
    spells: [],
    ...p,
  };
}

function rec(r: Partial<MatchRecord>): MatchRecord {
  return {
    gameId: 1,
    date: "2026-11-30",
    time: "20:00:00",
    queueId: 450,
    championId: 81,
    result: "win",
    actions: [],
    log: [],
    ...r,
  };
}

/** A game where I deal `mine` damage and two teammates deal `a` and `b`. */
function detailed(mine: number, a: number, b: number, kda: [number, number, number], extra: Partial<MatchRecord> = {}): MatchRecord {
  return rec({
    detail: {
      durationSec: 1200,
      players: [
        player({ isMe: true, championId: extra.championId ?? 81, damageToChampions: mine, kills: kda[0], deaths: kda[1], assists: kda[2] }),
        player({ damageToChampions: a }),
        player({ damageToChampions: b }),
        player({ teamId: 200, damageToChampions: 999_999 }),
      ],
    },
    ...extra,
  });
}

describe("aggregateByChampion", () => {
  it("counts only won and lost games and averages detail where it exists", () => {
    const stats = aggregateByChampion([
      detailed(50, 30, 20, [10, 2, 5]),
      detailed(10, 60, 30, [2, 4, 9], { result: "loss", date: "2026-12-01" }),
      rec({ result: "notPlayed" }),
      rec({ result: "unknown" }),
      rec({ result: "win" }), // no detail: counts for games and wins only
    ]);
    expect(stats).toHaveLength(1);
    const s = stats[0];
    expect(s.games).toBe(3);
    expect(s.wins).toBe(2);
    expect(winRate(s)).toBeCloseTo(2 / 3);
    expect(s.detailGames).toBe(2);
    expect(kdaRatio(s)).toBeCloseTo((12 + 14) / 6);
    expect(avgDamageShare(s)).toBeCloseTo((50 + 10) / 2);
    expect(s.topDamage).toBe(1);
    expect(s.last).toBe("2026-12-01 20:00:00");
  });

  it("falls back to the detail's champion when the record has none", () => {
    expect(aggregateByChampion([rec({ championId: null })])).toEqual([]);
    const withDetailChamp = aggregateByChampion([
      rec({
        championId: null,
        detail: { durationSec: 1, players: [player({ isMe: true, championId: 22 })] },
      }),
    ]);
    expect(withDetailChamp[0].championId).toBe(22);
  });
});

describe("recordsForAccount", () => {
  const mine = rec({ puuid: "me", gameId: 1 });
  const other = rec({ puuid: "alt", gameId: 2 });
  const legacyMine = detailed(1, 1, 1, [0, 0, 0], { gameId: 3 });
  const legacyOther = rec({ gameId: 4, detail: { durationSec: 1, players: [player({})] } });

  it("keeps only records tagged with the account; legacy ones may be another account's", () => {
    // `isMe` of a legacy record marks whoever was logged in when its detail was fetched,
    // so an alt account's old game must not count for the main account.
    const ids = recordsForAccount([mine, other, legacyMine, legacyOther], "me").map((r) => r.gameId);
    expect(ids).toEqual([1]);
  });

  it("counts the won or lost games no account has claimed yet", () => {
    const dodge = rec({ result: "notPlayed" });
    expect(unownedGames([mine, other, legacyMine, legacyOther, dodge])).toBe(2);
  });

  it("keeps everything when no account is known", () => {
    expect(recordsForAccount([mine, other], null)).toHaveLength(2);
  });
});

describe("sortStats and statBadge", () => {
  const a = aggregateByChampion([rec({ championId: 1 }), rec({ championId: 1, result: "loss" })])[0];
  const b = aggregateByChampion([rec({ championId: 2 })])[0];

  it("sorts by the chosen key with a stable tie-break", () => {
    expect(sortStats([b, a], "games").map((s) => s.championId)).toEqual([1, 2]);
    expect(sortStats([a, b], "winRate").map((s) => s.championId)).toEqual([2, 1]);
    expect(sortStats([a, b], "winRate", false).map((s) => s.championId)).toEqual([1, 2]);
  });

  it("greys out small samples", () => {
    expect(statBadge(a)).toEqual({ text: "2 場 50%", low: true });
    expect(statBadge(undefined)).toBeNull();
  });
});

describe("championGames", () => {
  it("lists exactly the games the champion's stats row counts", () => {
    const records = [
      rec({ puuid: "me", gameId: 1 }),
      rec({ puuid: "me", gameId: 2, result: "loss" }),
      rec({ puuid: "me", gameId: 3, result: "notPlayed" }), // dodge
      rec({ puuid: "me", gameId: 4, result: "unknown" }),
      rec({ puuid: "alt", gameId: 5 }), // another account
      rec({ gameId: 6 }), // unclaimed legacy record
      rec({ puuid: "me", gameId: 7, championId: 22 }),
    ];
    const row = aggregateByChampion(recordsForAccount(records, "me")).find((s) => s.championId === 81);
    const games = championGames(records, "me", 81);
    expect(games.map((r) => r.gameId)).toEqual([1, 2]);
    expect(games).toHaveLength(row?.games ?? -1);
  });
});
