import { describe, expect, it } from "vitest";
import { setHtml } from "./overview";

describe("setHtml", () => {
  it("leaves the DOM alone when nothing changed, so a pressed button keeps its click", () => {
    const writes: string[] = [];
    const el = { set innerHTML(html: string) { writes.push(html); } } as unknown as HTMLElement;
    for (const html of ["<b>1</b>", "<b>1</b>", "<b>2</b>", "", "", "<b>2</b>"]) setHtml(el, html);
    expect(writes).toEqual(["<b>1</b>", "<b>2</b>", "", "<b>2</b>"]);
  });
});
