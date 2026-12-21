import { describe, expect, it } from "vitest";
import { tradeVerdict, type TradeRules } from "./tradeSim";
import type { TierChampion } from "./types";

const champ = (id: number, n: string, t: string, f = ""): TierChampion => ({ id, n, t, f });
const ez = champ(81, "伊澤瑞爾", "順手");
const nami = champ(267, "娜米", "本命");
const scores = { 81: 65, 267: 95 };
const rules: TradeRules = { threshold: 10, rejectTiers: "本命", friendPolicy: "manual", isFriend: false };

describe("trade rule check", () => {
  it("accepts a big enough gain and shows the math", () => {
    expect(tradeVerdict(ez, nami, scores, rules)).toEqual({ kind: "accept", why: "娜米 95 − 伊澤瑞爾 65 = +30，達到 10 分" });
    expect(tradeVerdict(ez, nami, scores, { ...rules, threshold: 40 })).toEqual({ kind: "skip", why: "娜米 95 − 伊澤瑞爾 65 = +30，沒到 40 分" });
  });

  it("never gives away a protected tier and leaves a conflict to the player", () => {
    expect(tradeVerdict(nami, ez, scores, rules).kind).toBe("reject");
    const better = champ(1, "安妮", "本命");
    const conflict = tradeVerdict(nami, better, { ...scores, 1: 100 }, { ...rules, threshold: 5 });
    expect(conflict).toEqual({ kind: "skip", why: "高出 5 分達到門檻，但手上是本命，留給你決定" });
  });

  it("follows flags and the friend policy before scores", () => {
    expect(tradeVerdict({ ...ez, f: "lock" }, nami, scores, rules)).toEqual({ kind: "reject", why: "伊澤瑞爾標為不換出" });
    expect(tradeVerdict(ez, { ...nami, f: "nograb" }, scores, rules).kind).toBe("reject");
    expect(tradeVerdict({ ...ez, f: "give" }, nami, scores, rules).kind).toBe("accept");
    expect(tradeVerdict(nami, ez, scores, { ...rules, isFriend: true, friendPolicy: "auto_accept" }).kind).toBe("accept");
    expect(tradeVerdict(nami, ez, scores, { ...rules, isFriend: true }).kind).toBe("skip");
    expect(tradeVerdict(nami, ez, scores, { ...rules, isFriend: true, friendPolicy: "same_as_stranger" }).kind).toBe("reject");
  });

  it("uses plain text without emoji or brackets", () => {
    const unranked = champ(2, "阿璃", "未分類");
    const all = [
      tradeVerdict(ez, ez, scores, rules),
      tradeVerdict(ez, unranked, { ...scores, 2: null }, rules),
      tradeVerdict(nami, unranked, { ...scores, 2: null }, rules),
      tradeVerdict(unranked, champ(3, "提摩", "封印"), { ...scores, 2: null, 3: 20 }, rules),
    ];
    for (const { why } of all) expect(why).not.toMatch(/[【】🤝⚠️🔒🎁⛔]/u);
  });
});
