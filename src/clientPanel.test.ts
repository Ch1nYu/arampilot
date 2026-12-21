import { describe, expect, it } from "vitest";
import {
  champSelectDeadline, champTimerText, justRaised, readyCheckLine, secondsLeft, type ReadyCheckView,
} from "./clientPanel";

const view = (over: Partial<ReadyCheckView> = {}): ReadyCheckView => ({
  active: true,
  response: "None",
  left_sec: 10,
  auto_accept: false,
  raised: true,
  ...over,
});

describe("secondsLeft", () => {
  it("counts down from the moment the event arrived", () => {
    expect(secondsLeft(10, 1_000, 1_000)).toBe(10);
    expect(secondsLeft(10, 1_000, 4_200)).toBe(7);
    expect(secondsLeft(10, 1_000, 20_000)).toBe(0);
    expect(secondsLeft(Number.NaN, 0, 0)).toBe(0);
  });
});

describe("readyCheckLine", () => {
  it("offers accept and decline until the player answers", () => {
    expect(readyCheckLine(view(), 9)).toEqual({ head: "找到對戰", detail: "剩 9 秒", buttons: true });
    expect(readyCheckLine(view({ auto_accept: true }), 9)?.detail).toContain("會自動接受");
    expect(readyCheckLine(view({ response: "Accepted" }), 4)).toEqual({
      head: "已接受對戰",
      detail: "等其他人接受 · 剩 4 秒",
      buttons: false,
    });
    expect(readyCheckLine(view({ response: "Declined" }), 4)?.buttons).toBe(false);
    expect(readyCheckLine(view({ active: false }), 4)).toBeNull();
  });
});

describe("justRaised", () => {
  it("shows the overview once, when the app comes forward for a ready check", () => {
    const idle = view({ active: false, raised: false });
    expect(justRaised(idle, view())).toBe(true);
    expect(justRaised(view(), view({ left_sec: 8 })), "later updates of the same check").toBe(false);
    expect(justRaised(view({ raised: false }), view()), "auto accept failed meanwhile").toBe(true);
    expect(justRaised(idle, view({ raised: false })), "not raised").toBe(false);
    expect(justRaised(view(), idle)).toBe(false);
  });
});

describe("champSelectDeadline", () => {
  const session = (timer: Record<string, unknown>) => ({ timer });

  it("subtracts the time since the client's snapshot, like the backend", () => {
    const now = 100_000;
    const got = champSelectDeadline(
      session({ adjustedTimeLeftInPhase: 30_000, totalTimeInPhase: 93_000, internalNowInEpochMs: now - 2_000, phase: "BAN_PICK" }),
      now,
    );
    expect(got).toEqual({ deadline: now + 28_000, phase: "BAN_PICK" });
  });

  it("ignores endless and unreadable timers", () => {
    expect(champSelectDeadline(session({ isInfinite: true, adjustedTimeLeftInPhase: 1, totalTimeInPhase: 1 }), 0)).toBeNull();
    expect(champSelectDeadline(session({ adjustedTimeLeftInPhase: 5_000, totalTimeInPhase: 0 }), 0)).toBeNull();
    expect(champSelectDeadline(session({ totalTimeInPhase: 5_000 }), 0)).toBeNull();
    expect(champSelectDeadline({}, 0)).toBeNull();
    expect(champSelectDeadline(null, 0)).toBeNull();
  });

  it("continues the header's 選角 line, naming only the other sub-phases", () => {
    expect(champTimerText("BAN_PICK", 41)).toBe("· 剩 41 秒");
    expect(champTimerText("", 41)).toBe("· 剩 41 秒");
    expect(champTimerText("PLANNING", 20)).toBe("· 預選剩 20 秒");
    expect(champTimerText("FINALIZATION", 12)).toBe("· 最後準備剩 12 秒");
    expect(champTimerText("GAME_STARTING", 0)).toBe("· 遊戲即將開始");
  });
});
