import { expect, it, vi } from "vitest";
import { renderTiers } from "./heroPage";

vi.mock("./state", () => ({
  state: {
    profileList: [
      { id: 81, n: "伊澤瑞爾", t: "本命", f: "lock" },
      { id: 1, n: "安妮", t: "本命", f: "" },
    ],
    championStats: new Map([[81, { games: 12, wins: 7 }]]),
  },
}));

it("shows the tier score and a flag badge without match count or win rate", () => {
  const board = { innerHTML: "", querySelectorAll: () => [] };
  vi.stubGlobal("document", { getElementById: (id: string) => id === "tiers" ? board : null });
  try {
    renderTiers();
    expect(board.innerHTML).toContain('<span class="sc">100</span>');
    expect(board.innerHTML).toContain('<i class="fl" aria-label="不換出">🔒</i>');
    expect(board.innerHTML).toContain('<span class="nm">伊澤瑞爾</span>');
    expect(board.innerHTML).toContain('title="伊澤瑞爾（不換出） · 右鍵設定標記"');
    expect(board.innerHTML).not.toMatch(/12 場|58%/);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("leaves the flag badge out of an unflagged chip and drops the native drag", () => {
  const board = { innerHTML: "", querySelectorAll: () => [] };
  vi.stubGlobal("document", { getElementById: (id: string) => id === "tiers" ? board : null });
  try {
    renderTiers();
    const annie = board.innerHTML.split('data-id="1"')[1].split("</div>")[0];
    expect(annie).not.toContain('class="fl"');
    expect(board.innerHTML).not.toContain("draggable");
  } finally {
    vi.unstubAllGlobals();
  }
});
