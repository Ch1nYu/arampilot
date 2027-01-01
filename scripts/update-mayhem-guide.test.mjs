import { describe, expect, it } from "vitest";
import { buildGuide, isOrdinaryAugment, parseBuildData, recommend, serialize } from "./update-mayhem-guide.mjs";

const RARITY = { 1: "kPrismatic", 2: "kGold", 3: "kSilver" };
/** Two champions; augment ids 11-13 are prismatic, 21-23 gold, 31-33 silver. */
function sources() {
  const ids = [11, 12, 13, 21, 22, 23, 31, 32, 33];
  const row = (id, i) => ({ id, wr: 0.55, g: 1000, pick: id / 1000, score: 0.09 - i / 100, lift: 0.1 });
  const top = () => ({ kPrismatic: [12, 11, 13].map(row), kGold: [21, 22, 23].map(row), kSilver: [31, 32, 33].map(row) });
  // The stats file is not sorted; only `score` carries the order.
  const stats = () => Object.fromEntries(Object.entries(top()).map(([k, rows]) => [k, rows.reverse()]));
  return {
    tierList: { patch_prefix: "16.24", champs: { 1: { top: top() }, 99: { top: top() } } },
    augmentStats: { 1: stats(), 99: stats() },
    buildData: { shortPatchZh: "26.24", championCores: { 1: [3031, 3006], 99: [3006, 3031] } },
    augments: ids.map((id) => ({ id, augmentNameId: `A${id}`, nameTRA: `名${id}`, rarity: RARITY[Math.floor(id / 10)] })),
    items: [{ id: 3031, name: "無盡之刃" }, { id: 3006, name: "狂戰士護脛" }],
    augmentLists: [{ modeName: "CHERRY", augmentList: [] }, { modeName: "KIWI", augmentList: ids.map((id) => `Maps/Augments/A${id}`) }],
    queues: [{ id: 2400, viableChampionRoster: [99, 1] }],
    generatedAt: "2026-12-31T00:00:00.000Z",
  };
}

it("keeps ids, pick rates and the recommendation order, and nothing else", () => {
  const guide = buildGuide(sources());
  expect(guide.champions[99]).toEqual({
    augments: {
      prismatic: [[12, 0.012], [11, 0.011], [13, 0.013]],
      gold: [[21, 0.021], [22, 0.022], [23, 0.023]],
      silver: [[31, 0.031], [32, 0.032], [33, 0.033]],
    },
    coreItems: [3006, 3031],
  });
  const text = serialize(guide);
  expect(JSON.parse(text)).toEqual(guide);
  expect(text).not.toMatch(/wr|score|lift|名|無盡/);
});

it("reads the page's build data", () => {
  expect(parseBuildData('<script>window.__ARAM_BUILD__={"a":{"b":1}}</script><script>x={}</script>')).toEqual({ a: { b: 1 } });
  expect(() => parseBuildData("<html></html>")).toThrow("__ARAM_BUILD__");
});

describe("picking the top three", () => {
  const table = (extra = {}) =>
    new Map([1, 2, 3, 4, 5].map((id) => [id, { id, augmentNameId: `A${id}`, nameTRA: `名${id}`, rarity: "kGold", ...extra[id] }]));
  const rows = (over = {}) => [1, 2, 3, 4, 5].map((id) => ({ id, score: 0.1 - id / 100, pick: 0.05, g: 1000, ...over[id] }));
  const ids = (result) => [result.picked.map((r) => r.id), result.filled];

  it("drops event augments, blank names and unknown ids however well they score", () => {
    for (const bad of [{ augmentNameId: "GoH_PentakillAug_R" }, { rarity: "kEventChoice" }, { nameTRA: "   " }]) {
      expect(isOrdinaryAugment(table({ 1: bad }).get(1))).toBe(false);
      expect(ids(recommend(rows(), table({ 1: bad })))).toEqual([[2, 3, 4], 0]);
    }
    const unknown = table();
    unknown.delete(1);
    expect(ids(recommend(rows(), unknown))).toEqual([[2, 3, 4], 0]);
  });

  it("passes over rare picks and small samples, limits included", () => {
    expect(ids(recommend(rows({ 1: { pick: 0.0099 }, 2: { g: 199 } }), table()))).toEqual([[3, 4, 5], 0]);
    expect(ids(recommend(rows({ 1: { pick: 0.01, g: 200 } }), table()))).toEqual([[1, 2, 3], 0]);
  });

  it("fills up from the rare ones by score, never with an event augment", () => {
    const rare = { pick: 0.001 };
    const result = recommend(rows({ 1: rare, 2: rare, 3: rare, 4: rare }), table({ 1: { augmentNameId: "GoH_PentakillAug_Q" } }));
    expect(ids(result)).toEqual([[5, 2, 3], 2]);
  });

  it("reports fills and still fails when even those run out", () => {
    const s = sources();
    s.augmentStats[1].kGold.forEach((r) => (r.pick = 0.001));
    const fills = [];
    buildGuide({ ...s, onFill: (...args) => fills.push(args) });
    expect(fills).toEqual([["1", "gold", 3]].map(([id, ...rest]) => [Number(id), ...rest]));
    s.augments.find((a) => a.id === 21).augmentNameId = "GoH_X";
    expect(() => buildGuide(s)).toThrow("distinct augments");
  });
});

describe("refuses to build when", () => {
  const cases = {
    "a champion is missing": [(s) => delete s.tierList.champs[1], "champion 1 is missing"],
    "a rarity repeats an augment": [
      (s) => {
        s.tierList.champs[1].top.kGold[1].id = 21;
        s.augmentStats[1].kGold[1].id = 21;
      },
      "distinct augments",
    ],
    "an augment has no name": [(s) => (s.augments[0].nameTRA = "   "), "distinct augments"],
    "the site's order is no longer by score": [(s) => s.tierList.champs[1].top.kGold.reverse(), "order is not by score"],
    "a score is missing": [(s) => delete s.augmentStats[1].kGold[0].score, "lack score"],
    "an augment is outside the KIWI pool": [(s) => s.augmentLists[1].augmentList.shift(), "not in the KIWI pool"],
    "an augment has another rarity": [(s) => (s.augments[0].rarity = "kGold"), "listed as"],
    "Arena's 48 appears": [
      (s) => {
        s.augments.push({ id: 48, augmentNameId: "JeweledGauntlet", nameTRA: "寶石手套", rarity: "kPrismatic" });
        s.tierList.champs[1].top.kPrismatic[0].id = 48;
        s.augmentStats[1].kPrismatic[2].id = 48;
      },
      "Arena augment 48",
    ],
    "a core item has no name": [(s) => (s.items[0].name = ""), "item 3031"],
    "a champion lacks core items": [(s) => (s.buildData.championCores[1] = [3031]), "core items"],
    "the two sources are on different patches": [(s) => (s.buildData.shortPatchZh = "26.23"), "patch mismatch"],
    "the queue has no roster": [(s) => (s.queues = []), "viableChampionRoster"],
  };
  for (const [name, [spoil, message]] of Object.entries(cases)) {
    it(name, () => {
      const s = sources();
      spoil(s);
      expect(() => buildGuide(s)).toThrow(message);
    });
  }
});

it("refuses to write win rates, scores or an oversized file", () => {
  const guide = buildGuide(sources());
  for (const key of ["wr", "score", "lift"]) expect(() => serialize({ ...guide, [key]: 0.5 })).toThrow("win rates");
  expect(() => serialize({ ...guide, note: "x".repeat(60_000) })).toThrow("bytes");
});
