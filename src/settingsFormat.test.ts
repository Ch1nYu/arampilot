import { describe, expect, it } from "vitest";
import { backupReasonLabel, formatBackupStamp, formatDuration, phaseText } from "./settingsFormat";

describe("settingsFormat", () => {
  it("formats durations at the right granularity", () => {
    expect(formatDuration(4_200)).toBe("4 秒");
    expect(formatDuration(192_000)).toBe("3 分 12 秒");
    expect(formatDuration(7_500_000)).toBe("2 小時 5 分");
    expect(formatDuration(-5)).toBe("0 秒");
  });

  it("formats backup stamps and leaves other text alone", () => {
    expect(formatBackupStamp("20261201-093015")).toBe("2026/12/01 09:30");
    expect(formatBackupStamp("bad")).toBe("bad");
  });

  it("labels known backup reasons and falls back to the raw one", () => {
    expect(backupReasonLabel("before-restore")).toBe("還原備份前");
    expect(backupReasonLabel("discard-ranking")).toBe("捨棄未儲存排序前");
    expect(backupReasonLabel("daily")).toBe("每日自動備份");
    expect(backupReasonLabel("manual")).toBe("手動備份");
    expect(backupReasonLabel("something-new")).toBe("something-new");
    expect(backupReasonLabel("")).toBe("手動");
  });

  it("labels phases", () => {
    expect(phaseText("ChampSelect")).toBe("選角中");
    expect(phaseText(null)).toBe("—");
    expect(phaseText("Custom")).toBe("Custom");
  });
});
