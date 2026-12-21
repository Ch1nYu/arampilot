import { describe, expect, it } from "vitest";
import { versionReasonLabel, versionWhen } from "./rankingVersions";

describe("version labels", () => {
  it("names each snapshot trigger", () => {
    expect(versionReasonLabel("open")).toBe("開啟 App");
    expect(versionReasonLabel("switch", "雙人排")).toBe("切換到「雙人排」之前");
    expect(versionReasonLabel("switch")).toBe("切換存檔之前");
    expect(versionReasonLabel("restore")).toBe("還原版本之前");
    expect(versionReasonLabel("mastery-seed")).toBe("專精初排之前");
    expect(versionReasonLabel("reset")).toBe("全部重置之前");
    expect(versionReasonLabel("migrate")).toBe("改版前最後一次手動儲存");
    expect(versionReasonLabel("")).toBe("自動");
  });

  it("says today / yesterday / date relative to now", () => {
    const now = new Date(2026, 11, 21, 15, 0, 0);
    expect(versionWhen("20261221-140312", now)).toBe("今天 14:03");
    expect(versionWhen("20261220-221000", now)).toBe("昨天 22:10");
    expect(versionWhen("20261218-230200", now)).toBe("12/18 23:02");
    expect(versionWhen("20251218-230200", now)).toBe("2025/12/18 23:02");
    expect(versionWhen("garbage", now)).toBe("garbage");
    // Across a year boundary, yesterday is still 昨天.
    expect(versionWhen("20261231-230000", new Date(2027, 0, 1, 9))).toBe("昨天 23:00");
  });
});
