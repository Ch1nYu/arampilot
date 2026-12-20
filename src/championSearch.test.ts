import { describe, expect, it } from "vitest";
import { BUILTIN_CHAMPIONS } from "./champions";
import { CHAMPION_NAMES_EN } from "./championNamesEn";
import { matchesChampion } from "./championSearch";

describe("matchesChampion", () => {
  it("matches the Chinese name", () => {
    expect(matchesChampion("伊澤", 81, "伊澤瑞爾")).toBe(true);
    expect(matchesChampion("安妮", 81, "伊澤瑞爾")).toBe(false);
  });

  it("matches the English name in any case", () => {
    expect(matchesChampion("ezreal", 81, "伊澤瑞爾")).toBe(true);
    expect(matchesChampion("EZ", 81, "伊澤瑞爾")).toBe(true);
    expect(matchesChampion("annie", 81, "伊澤瑞爾")).toBe(false);
  });

  it("ignores spaces and punctuation on both sides", () => {
    expect(matchesChampion("kaisa", 145, "凱莎")).toBe(true);
    expect(matchesChampion("lee sin", 64, "李星")).toBe(true);
    expect(matchesChampion("leesin", 64, "李星")).toBe(true);
    expect(matchesChampion("drmundo", 36, "蒙多醫生")).toBe(true);
    expect(matchesChampion("睿娜妲格萊", 888, "睿娜妲．格萊斯克")).toBe(true);
  });

  it("matches the client alias where the name differs", () => {
    expect(matchesChampion("wukong", 62, "悟空")).toBe(true);
    expect(matchesChampion("monkeyking", 62, "悟空")).toBe(true);
  });

  it("no longer matches the score or the flag icon", () => {
    expect(matchesChampion("9", 1, "安妮")).toBe(false);
    expect(matchesChampion("🔒", 1, "安妮")).toBe(true); // symbols are dropped, so this is an empty query
  });

  it("treats an empty query as a match and an unknown id by its Chinese name only", () => {
    expect(matchesChampion("  ", 1, "安妮")).toBe(true);
    expect(matchesChampion("安", 99999, "安新")).toBe(true);
    expect(matchesChampion("annie", 99999, "安新")).toBe(false);
  });

  it("has an English name for every built-in champion", () => {
    expect(BUILTIN_CHAMPIONS.filter((c) => !CHAMPION_NAMES_EN[c.id])).toEqual([]);
  });
});
