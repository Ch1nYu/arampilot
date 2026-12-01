import { expect, it, vi } from "vitest";
import { renderTiers } from "./heroPage";

vi.mock("./state", () => ({
  state: {
    profileList: [{ id: 81, n: "伊澤瑞爾", t: "本命", f: "lock" }],
    championStats: new Map([[81, { games: 12, wins: 7 }]]),
  },
}));

it("shows the tier score and flag without match count or win rate", () => {
  const board = { innerHTML: "", querySelectorAll: () => [] };
  vi.stubGlobal("document", { getElementById: (id: string) => id === "tiers" ? board : null });
  try {
    renderTiers();
    expect(board.innerHTML).toContain('<span class="sc">100</span>');
    expect(board.innerHTML).toContain('data-flag>🔒');
    expect(board.innerHTML).not.toMatch(/12 場|58%/);
  } finally {
    vi.unstubAllGlobals();
  }
});
