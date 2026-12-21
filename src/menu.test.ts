import { describe, expect, it } from "vitest";
import { menuPosition, nextEnabled } from "./menu";

const viewport = { width: 1000, height: 700 };
const size = { width: 200, height: 150 };

describe("menu placement", () => {
  it("opens below the anchor, left-aligned or right-aligned", () => {
    expect(menuPosition({ x: 100, y: 50, bottom: 80 }, size, viewport)).toEqual({ left: 100, top: 80 });
    expect(menuPosition({ x: 600, y: 50, bottom: 80, alignEnd: true }, size, viewport)).toEqual({ left: 400, top: 80 });
  });

  it("stays inside the window with an 8px margin", () => {
    expect(menuPosition({ x: 950, y: 10 }, size, viewport).left).toBe(792);
    expect(menuPosition({ x: 2, y: 10 }, size, viewport).left).toBe(8);
    expect(menuPosition({ x: 50, y: 10, alignEnd: true }, size, viewport).left).toBe(8);
  });

  it("flips above the anchor when there is no room below", () => {
    expect(menuPosition({ x: 100, y: 600, bottom: 630 }, size, viewport).top).toBe(450);
    // A right-click near the bottom: the point itself is the anchor.
    expect(menuPosition({ x: 100, y: 690 }, size, viewport).top).toBe(540);
    // No room above either: pin to the bottom margin.
    expect(menuPosition({ x: 100, y: 100, bottom: 130 }, { width: 200, height: 640 }, viewport).top).toBe(52);
  });
});

describe("menu keyboard", () => {
  it("moves to the next enabled row and wraps", () => {
    const disabled = [false, true, false, false];
    expect(nextEnabled(disabled, 0, 1)).toBe(2);
    expect(nextEnabled(disabled, 3, 1)).toBe(0);
    expect(nextEnabled(disabled, 0, -1)).toBe(3);
    expect(nextEnabled(disabled, 2, -1)).toBe(0);
    expect(nextEnabled(disabled, -1, 1)).toBe(0);
    expect(nextEnabled([true, true], 0, 1)).toBe(-1);
  });
});
