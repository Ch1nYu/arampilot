import { afterEach, describe, expect, it, vi } from "vitest";
import { chipHtml, dragTierIds, renderTiers, searchHits, stepHit } from "./heroPage";
import { state } from "./state";
import { beforeIdFor, cardInsertIndex, cellPos, moveChampion, previewOrders, type TierGrid } from "./tierDrag";
import { calculateScores } from "./tiers";
import type { TierChampion } from "./types";

vi.mock("./state", () => ({
  state: {
    profileList: [
      { id: 81, n: "伊澤瑞爾", t: "本命", f: "lock" },
      { id: 1, n: "安妮", t: "本命", f: "" },
      { id: 22, n: "艾希", t: "未分類", f: "" },
    ],
    championStats: new Map([[81, { games: 12, wins: 7 }]]),
  },
}));

function renderBoard(): string {
  const board = { innerHTML: "", classList: { toggle: () => {} }, querySelectorAll: () => [], querySelector: () => null };
  const elements: Record<string, unknown> = { tiers: board };
  vi.stubGlobal("document", { getElementById: (id: string) => elements[id] ?? null });
  renderTiers();
  return board.innerHTML;
}

afterEach(() => vi.unstubAllGlobals());

describe("chip", () => {
  it("shows the score and draws a flag as an SVG badge, not an emoji", () => {
    const html = chipHtml({ id: 81, n: "伊澤瑞爾", t: "本命", f: "lock" }, 100);
    expect(html).toContain('<span class="sc">100</span>');
    expect(html).toContain('<svg class="fl lock" aria-hidden="true"><use href="#i-lock"/></svg>');
    expect(html).toContain('aria-label="伊澤瑞爾（不換出）"');
    expect(html).not.toMatch(/🔒|🎁|⛔/);
  });

  it("has no badge or placeholder without a flag, and no native drag", () => {
    const html = chipHtml({ id: 1, n: "安妮", t: "本命", f: "" }, 95);
    expect(html).toContain('<span class="av"><img src="http://icon.localhost/thumb/1.png"');
    expect(html).not.toContain('class="fl');
    expect(html).not.toContain("draggable");
  });

  it("leaves the score blank for 未分類", () => {
    expect(chipHtml({ id: 22, n: "艾希", t: "未分類", f: "" }, null)).toContain('<span class="sc"></span>');
  });
});

describe("board", () => {
  it("draws every tier without a box, with its count and the score range as a hint", () => {
    const html = renderBoard();
    expect(html).toContain('<section class="tier" data-t="本命"><div class="tier-h" title="90–100 分"><i class="tdot t1"></i><span class="tn">本命</span><span class="n">2</span></div>');
    expect(html).not.toMatch(/12 場|58%/);
    expect(html.indexOf('data-id="81"')).toBeLessThan(html.indexOf('data-id="1"'));
  });

  it("gives 未分類 a fold button, folded by default", () => {
    const html = renderBoard();
    expect(html).toContain('<section class="tier unr" data-t="未分類">');
    expect(html).toContain('<button type="button" class="tier-fold" aria-expanded="false">');
  });

  it("keeps the 依帳號專精初排 empty state in the board, hidden until nothing is ranked", () => {
    const html = renderBoard();
    expect(html).toContain('<div class="board-empty" id="boardEmpty" hidden><b>還沒有排序</b>');
    expect(html).toContain('data-act="seed">依帳號專精初排</button>');
    expect(state.profileList.length).toBe(3);
  });
});

/** 愛角 as the owner had it: 希維爾 third (86), 李星 last (78); the other tiers are empty. */
const LOVED: TierChampion[] = [
  { id: 25, n: "魔甘娜", t: "愛角", f: "" },
  { id: 99, n: "拉克絲", t: "愛角", f: "" },
  { id: 15, n: "希維爾", t: "愛角", f: "" },
  { id: 223, n: "貪啃奇", t: "愛角", f: "" },
  { id: 222, n: "吉茵珂絲", t: "愛角", f: "" },
  { id: 202, n: "燼", t: "愛角", f: "" },
  { id: 51, n: "凱特琳", t: "愛角", f: "" },
  { id: 161, n: "威寇茲", t: "愛角", f: "" },
  { id: 267, n: "娜米", t: "愛角", f: "" },
  { id: 64, n: "李星", t: "愛角", f: "" },
  { id: 22, n: "艾希", t: "未分類", f: "" },
];

describe("search locates instead of filtering", () => {
  const saved = state.profileList;
  afterEach(() => {
    state.profileList = saved;
  });

  it("finds matches in board order by Chinese or English name, none for an empty query", () => {
    expect(searchHits(LOVED, "si")).toEqual([15, 64]);
    expect(searchHits(LOVED, "李")).toEqual([64]);
    expect(searchHits(LOVED, "ashe")).toEqual([22]);
    expect(searchHits(LOVED, "  ")).toEqual([]);
    expect(searchHits(LOVED, "~ '")).toEqual([]);
  });

  it("walks the matches like Ctrl+F, wrapping at both ends", () => {
    expect(stepHit(0, 3, 1)).toBe(1);
    expect(stepHit(2, 3, 1)).toBe(0);
    expect(stepHit(0, 3, -1)).toBe(2);
    expect(stepHit(-1, 3, 1)).toBe(0);
    expect(stepHit(-1, 3, -1)).toBe(2);
    expect(stepHit(0, 0, 1)).toBe(-1);
  });

  it("rings the matches and hides no chip; 未分類 opens only for a match inside it", () => {
    state.profileList = LOVED;
    const chips = LOVED.map((c) => {
      const cls = new Set<string>();
      return {
        dataset: { id: String(c.id) },
        cls,
        classList: {
          toggle: (k: string, on: boolean) => void (on ? cls.add(k) : cls.delete(k)),
          add: (k: string) => void cls.add(k),
          remove: (k: string) => void cls.delete(k),
        },
      };
    });
    const boardCls = new Set<string>();
    const unrCls = new Set<string>(["folded"]);
    const unr = {
      classList: { toggle: (k: string, on: boolean) => void (on ? unrCls.add(k) : unrCls.delete(k)) },
      querySelector: () => null,
    };
    const board = {
      innerHTML: "",
      classList: { toggle: (k: string, on: boolean) => void (on ? boardCls.add(k) : boardCls.delete(k)) },
      querySelectorAll: (sel: string) => (sel === ".chip" ? chips : []),
      querySelector: (sel: string) => {
        if (sel === ".tier.unr") return unr;
        if (sel === ".chip.hit-cur") return chips.find((c) => c.cls.has("hit-cur")) ?? null;
        const id = /data-id="(\d+)"/.exec(sel)?.[1];
        return chips.find((c) => c.dataset.id === id) ?? null;
      },
    };
    const input = { value: "si" };
    const count = { textContent: "" };
    const elements: Record<string, unknown> = { tiers: board, search: input, searchCount: count };
    vi.stubGlobal("document", { getElementById: (id: string) => elements[id] ?? null });

    renderTiers();
    const hit = chips.filter((c) => c.cls.has("hit")).map((c) => Number(c.dataset.id));
    expect(hit).toEqual([15, 64]);
    expect(chips.every((c) => !c.cls.has("hide"))).toBe(true);
    expect(chips.find((c) => c.cls.has("hit-cur"))?.dataset.id).toBe("15");
    expect(boardCls.has("searching")).toBe(true);
    expect(count.textContent).toBe("1/2");
    expect(unrCls.has("folded")).toBe(true);

    input.value = "ashe";
    renderTiers();
    expect(unrCls.has("folded")).toBe(false);
  });

  it("a drag during a search lands among the whole tier, so a drop in place keeps 希維爾 at 86", () => {
    // The bug: with the search hiding everyone but 希維爾 and 李星, the drop measured only those two,
    // so putting 希維爾 back 'in place' inserted it right before 李星 and gave it 李星's neighbourhood score.
    const list = LOVED.map((c) => ({ ...c }));
    expect(searchHits(list, "si")).toEqual([15, 64]);
    const before = calculateScores(list);
    expect(before[15]).toBe(86);

    // What the drag measures for 愛角, whatever the search rings.
    const ids = dragTierIds(list, "愛角");
    expect(ids).toEqual(LOVED.filter((c) => c.t === "愛角").map((c) => c.id));
    const grid: TierGrid = {
      tier: "愛角", x0: 0, y0: 0, cols: 5, cellW: 146, cellH: 36, gapX: 6, gapY: 6,
      top: 0, bottom: 80, left: 0, right: 760, ids, collapsed: false,
    };
    const ownSlot = ids.indexOf(15);
    const pos = cellPos(grid, ownSlot);
    const others = ids.filter((id) => id !== 15).length;
    const index = cardInsertIndex(grid, others, pos.x + 20, pos.y + 18, pos.x, pos.y, ownSlot);
    const target = { tier: "愛角", index };
    const orders = previewOrders([grid], 15, target);
    moveChampion(list, 15, "愛角", beforeIdFor(orders, target, 15));

    expect(list.map((c) => c.id)).toEqual(LOVED.map((c) => c.id));
    expect(calculateScores(list)).toEqual(before);
  });
});
