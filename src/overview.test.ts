import { describe, expect, it } from "vitest";
import { bestBenchId, setHtml } from "./overview";
import { calculateScores } from "./tiers";
import type { TierChampion } from "./types";

describe("setHtml", () => {
  it("leaves the DOM alone when nothing changed, so a pressed button keeps its click", () => {
    const writes: string[] = [];
    const el = { set innerHTML(html: string) { writes.push(html); } } as unknown as HTMLElement;
    for (const html of ["<b>1</b>", "<b>1</b>", "<b>2</b>", "", "", "<b>2</b>"]) setHtml(el, html);
    expect(writes).toEqual(["<b>1</b>", "<b>2</b>", "", "<b>2</b>"]);
  });
});

describe("bestBenchId", () => {
  // 12 champions in 本命 share the 11 scores 90-100: #6 and #7 both get 95.
  const profile: TierChampion[] = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, n: `#${i + 1}`, t: "本命", f: "" }));
  const scores = calculateScores(profile);

  it("suggests the higher ranked champion when scores are equal", () => {
    expect(scores[6]).toBe(scores[7]);
    expect(bestBenchId([7, 6], profile, scores, 40, 10)).toBe(6);
    expect(bestBenchId([6, 7], profile, scores, 40, 10)).toBe(6);
  });

  it("does not suggest an equal score at threshold 0", () => {
    expect(bestBenchId([7], profile, scores, scores[6], 0)).toBeNull();
    expect(bestBenchId([6], profile, scores, scores[7], 0)).toBeNull();
    expect(bestBenchId([5, 6], profile, scores, scores[7], 0)).toBe(5);
  });

  it("skips blocked champions and an unknown hand", () => {
    const blocked = profile.map((c) => (c.id === 1 ? { ...c, f: "nograb" } : c));
    expect(bestBenchId([1, 2], blocked, scores, 40, 10)).toBe(2);
    expect(bestBenchId([1], blocked, scores, 40, 10)).toBeNull();
    expect(bestBenchId([1], profile, scores, null, 0)).toBeNull();
  });
});
