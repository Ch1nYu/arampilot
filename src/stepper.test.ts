import { describe, expect, it } from "vitest";
import {
  formatClock, formatStepper, keyStepSpec, parseClock, parseStepperInput, sliderFraction, stepStepper, type StepperSpec,
} from "./formControls";

const time: StepperSpec = { min: 0, max: 3600, step: 15, time: true };
const secs: StepperSpec = { min: 0, max: 10, step: 0.1, dp: 1 };

describe("stepper", () => {
  it("steps within the range without float noise", () => {
    expect(stepStepper(0.6, 1, secs)).toBe(0.7);
    expect(stepStepper(0.1, -1, secs)).toBe(0);
    expect(stepStepper(9.95, 1, secs)).toBe(10);
    expect(stepStepper(0, -1, secs)).toBe(0);
  });

  it("keeps out-of-range legacy values instead of snapping to the far end", () => {
    const narrow: StepperSpec = { min: 180, max: 1200, step: 60, time: true };
    // 25:00 with a 20:00 maximum: + keeps it, − moves one step toward the range.
    expect(stepStepper(1500, 1, narrow)).toBe(1500);
    expect(stepStepper(1500, -1, narrow)).toBe(1440);
    expect(stepStepper(60, -1, narrow)).toBe(60);
    expect(stepStepper(60, 1, narrow)).toBe(120);
  });

  it("formats and parses MM:SS, keeping fractional legacy seconds", () => {
    expect(formatClock(479)).toBe("07:59");
    expect(formatClock(478.75)).toBe("07:58.75");
    expect(formatClock(3600)).toBe("60:00");
    expect(parseClock("07:58.75")).toBe(478.75);
    expect(parseClock("8:00")).toBe(480);
    expect(parseClock("soon")).toBeNull();
    expect(parseClock("08:00:00")).toBeNull();
    expect(stepStepper(478.75, 1, time)).toBe(493.75);
    expect(formatStepper(478.75, time)).toBe("07:58.75");
    expect(formatStepper(2, secs)).toBe("2.0");
  });

  it("clamps typed values and rejects text that does not parse", () => {
    expect(parseStepperInput("99:00", time)).toBe(3600);
    expect(parseStepperInput("07:30", time)).toBe(450);
    expect(parseStepperInput("abc", secs)).toBeNull();
    expect(parseStepperInput("", secs)).toBeNull();
    expect(parseStepperInput("12", secs)).toBe(10);
    expect(parseStepperInput("4.7", { min: 0, max: 40, step: 1 })).toBe(5);
  });
});

describe("number slider", () => {
  it("steps the number box by kstep, ten times with Shift", () => {
    const ff: StepperSpec = { min: 0, max: 3600, step: 5, time: true };
    expect(stepStepper(480, 1, keyStepSpec(ff, 1, false))).toBe(481);
    expect(stepStepper(480, -1, keyStepSpec(ff, 1, true))).toBe(470);
    expect(stepStepper(2, 1, keyStepSpec(secs, undefined, true))).toBe(3);
    expect(stepStepper(9.5, 1, keyStepSpec(secs, undefined, true))).toBe(10);
  });

  it("fills the slider by fraction and pins legacy values to the nearer end", () => {
    const ms: StepperSpec = { min: 50, max: 1000, step: 10 };
    expect(sliderFraction(50, ms)).toBe(0);
    expect(sliderFraction(525, ms)).toBe(0.5);
    expect(sliderFraction(1000, ms)).toBe(1);
    expect(sliderFraction(20, ms)).toBe(0);
    expect(sliderFraction(4000, ms)).toBe(1);
    expect(sliderFraction(3, { min: 5, max: 5, step: 1 })).toBe(0);
  });
});
