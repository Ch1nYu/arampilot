import { describe, expect, it } from "vitest";
import { placeSegmentIndicator, segmentBox } from "./formControls";

const button = (offsetLeft: number, offsetTop: number, offsetWidth: number, offsetHeight: number) =>
  ({ offsetLeft, offsetTop, offsetWidth, offsetHeight }) as HTMLElement;

describe("segment indicator", () => {
  it("takes the selected button's own box, so the gap to the edge matches on every side", () => {
    // A 232px control with a 1px edge and 2px gap: the last of three buttons ends 2px short of the edge.
    expect(segmentBox(button(153, 2, 75, 24))).toEqual({ left: 153, top: 2, width: 75, height: 24 });
  });

  it("has no box while the page holding the control is hidden", () => {
    expect(segmentBox(button(0, 0, 0, 0))).toBeNull();
  });

  it("sizes the pill directly instead of scaling a reference box", () => {
    const indicator = { style: {} as Record<string, string> } as unknown as HTMLElement;
    placeSegmentIndicator(indicator, { left: 77, top: 2, width: 76, height: 24 });
    expect(indicator.style).toMatchObject({ left: "77px", top: "2px", width: "76px", height: "24px" });
    expect(indicator.style.transform ?? "").toBe("");
  });
});
