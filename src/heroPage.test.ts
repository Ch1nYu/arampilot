import { afterEach, describe, expect, it, vi } from "vitest";
import { chipHtml, renderTiers } from "./heroPage";
import { state } from "./state";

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
  const board = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null };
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
