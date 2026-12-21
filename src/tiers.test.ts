import { describe, expect, it } from "vitest";
import { BUILTIN_CHAMPIONS } from "./champions";
import { calculateScores, createDefaultRoster, ensureAllBuiltinChampions, findTierInsertIndex, FLAG_ICON, seedTiersFromMastery, tierRangeText } from "./tiers";
import type { TierChampion } from "./types";

const champ = (id: number, tier: string): TierChampion => ({ id, n: `#${id}`, t: tier, f: "" });

describe("calculateScores", () => {
  it("spreads 本命 from 100 down to 90 in list order", () => {
    const sc = calculateScores([champ(1, "本命"), champ(2, "本命"), champ(3, "本命")]);
    expect(sc[1]).toBe(100);
    expect(sc[2]).toBe(95);
    expect(sc[3]).toBe(90);
  });

  it("gives a single member the top score of its tier", () => {
    const sc = calculateScores([champ(1, "順手"), champ(2, "愛角")]);
    expect(sc[1]).toBe(74);
    expect(sc[2]).toBe(89);
  });

  it("leaves 未分類 without a score", () => {
    const sc = calculateScores([champ(1, "未分類"), champ(2, "本命")]);
    expect(sc[1]).toBeNull();
    expect(sc[2]).toBe(100);
  });
});

describe("ensureAllBuiltinChampions", () => {
  it("adds the missing champions without duplicating existing ones", () => {
    const [first, second] = BUILTIN_CHAMPIONS;
    const list: TierChampion[] = [{ id: first.id, n: first.n, t: "本命", f: "lock" }];
    ensureAllBuiltinChampions(list);

    expect(list).toHaveLength(BUILTIN_CHAMPIONS.length);
    expect(list.filter((c) => c.id === first.id)).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: first.id, t: "本命", f: "lock" });
    expect(list).toContainEqual({ id: second.id, n: second.n, t: "未分類", f: "" });
  });

  it("leaves a full roster untouched", () => {
    const list = createDefaultRoster();
    ensureAllBuiltinChampions(list);
    expect(list).toHaveLength(BUILTIN_CHAMPIONS.length);
    expect(list.every((c) => c.t === "未分類" && c.f === "")).toBe(true);
  });
});

describe("findTierInsertIndex", () => {
  const list = [champ(1, "本命"), champ(2, "本命"), champ(3, "勉強"), champ(4, "未分類")];

  it("goes after the tier's last member", () => {
    expect(findTierInsertIndex(list, "本命")).toBe(2);
  });

  it("goes in front of the next tier that has members when the tier is empty", () => {
    expect(findTierInsertIndex(list, "愛角")).toBe(2);
    expect(findTierInsertIndex(list, "封印")).toBe(3);
  });

  it("goes to the end when no later tier has members", () => {
    expect(findTierInsertIndex([champ(1, "本命")], "封印")).toBe(1);
  });
});

describe("tier text", () => {
  it("gives the score range as a hint and nothing for 未分類", () => {
    expect(tierRangeText("本命")).toBe("90–100 分");
    expect(tierRangeText("未分類")).toBe("");
  });

  it("names SVG symbols for the flags instead of emoji", () => {
    expect(FLAG_ICON).toEqual({ lock: "i-lock", give: "i-swap", nograb: "i-ban" });
  });
});

describe("seedTiersFromMastery", () => {
  const m = (championId: number, championPoints: number) => ({ championId, championLevel: 1, championPoints, lastPlayTime: 0 });

  it("ranks played champions by points, keeps 封印 sealed and sends the unplayed to 未分類 by name", () => {
    const roster = [
      { id: 1, n: "b", t: "未分類", f: "" },
      { id: 2, n: "a", t: "愛角", f: "lock" },
      { id: 3, n: "c", t: "封印", f: "" },
      { id: 4, n: "d", t: "本命", f: "" },
    ];
    const seed = seedTiersFromMastery(roster, [m(1, 500), m(3, 9000), m(4, 100)]);
    expect(seed.list.map((c) => `${c.id}${c.t}`)).toEqual(["1本命", "4本命", "3封印", "2未分類"]);
    expect(seed.played).toBe(2);
    expect(seed.unplayed).toBe(1);
    // Flags stay; the seed only sets tiers.
    expect(seed.list.find((c) => c.id === 2)?.f).toBe("lock");
  });
});
