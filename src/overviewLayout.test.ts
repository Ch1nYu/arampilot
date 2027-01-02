import { describe, expect, it } from "vitest";
import { OVERVIEW_BODY, OVERVIEW_HEAD, OVERVIEW_SECTIONS, overviewBodyHtml, sectionHtml, type SectionName } from "./overviewLayout";

const mounted = (): SectionName[] => [
  ...OVERVIEW_BODY.flatMap((row) => (typeof row === "string" ? [row] : row.cols)),
  ...OVERVIEW_HEAD,
];

describe("overview layout", () => {
  it("stacks the sections in the order OVERVIEW_BODY gives", () => {
    const html = overviewBodyHtml();
    const order = [...html.matchAll(/data-section="(\w+)"/g)].map((m) => m[1]);
    expect(order).toEqual(["readyCheck", "card", "trade", "chat", "hand", "bench", "panel", "lastLog"]);
    // The phase track shares the title's row instead of taking one of its own.
    expect(OVERVIEW_HEAD).toEqual(["track"]);
    // 手上 and 板凳 sit side by side.
    expect(html).toMatch(/<div class="ov-cols" id="ovSelect"><div id="miniMyChamp"[^>]*><\/div><div id="miniBench"/);
  });

  it("follows a different order without touching the sections", () => {
    const html = overviewBodyHtml(["lastLog", "track"]);
    expect([...html.matchAll(/data-section="(\w+)"/g)].map((m) => m[1])).toEqual(["lastLog", "track"]);
  });

  it("mounts every section once, under the id its owner looks up", () => {
    const names = mounted();
    expect(new Set(names).size).toBe(names.length);
    const ids = Object.values(OVERVIEW_SECTIONS).map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps 打開 LoL 用戶端 off the overview but ready to mount", () => {
    expect(mounted()).not.toContain("openClient");
    expect(sectionHtml("openClient")).toContain('id="cpOpenClient"');
    expect(sectionHtml("openClient")).toContain("打開 LoL 用戶端");
  });

  it("starts the banners hidden and the columns shown", () => {
    for (const name of ["readyCheck", "card", "trade", "chat", "panel"] as const) {
      expect(sectionHtml(name)).toMatch(/ hidden>/);
    }
    for (const name of ["track", "hand", "bench", "lastLog"] as const) {
      expect(sectionHtml(name)).not.toMatch(/ hidden>/);
    }
  });

  it("keeps the phase steps and the log row the other modules fill", () => {
    const html = mounted().map(sectionHtml).join("");
    for (const phase of ["Lobby", "Matchmaking", "ReadyCheck", "ChampSelect", "InProgress"]) {
      expect(html).toContain(`id="st-${phase}"`);
    }
    for (const id of ["logShortTime", "logShortText", "logShortReason"]) expect(html).toContain(`id="${id}"`);
    expect(sectionHtml("lastLog")).toMatch(/^<button id="ovLastLog" class="log-line" data-section="lastLog" type="button" data-go="log" data-log-view="exec"/);
  });
});
