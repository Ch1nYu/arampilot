import { describe, expect, it } from "vitest";
import { POLL_BACKGROUND_MS, POLL_OVERVIEW_MS, pollIntervalMs } from "./polling";

describe("pollIntervalMs", () => {
  it("polls fast only while the overview is on screen", () => {
    expect(pollIntervalMs(true, false)).toBe(POLL_OVERVIEW_MS);
    expect(pollIntervalMs(false, false)).toBe(POLL_BACKGROUND_MS);
    expect(pollIntervalMs(true, true)).toBe(POLL_BACKGROUND_MS);
    expect(POLL_BACKGROUND_MS).toBeGreaterThanOrEqual(5000);
    expect(POLL_BACKGROUND_MS).toBeLessThanOrEqual(10000);
  });
});
