import { describe, expect, it } from "vitest";
import { normalizeAccent, normalizeThemePref, resolveTheme, toggledPref } from "./theme";

describe("theme preference", () => {
  it("keeps the three known values and falls back to dark", () => {
    expect(normalizeThemePref("light")).toBe("light");
    expect(normalizeThemePref("system")).toBe("system");
    expect(normalizeThemePref("dark")).toBe("dark");
    expect(normalizeThemePref(undefined)).toBe("dark");
    expect(normalizeThemePref("neon")).toBe("dark");
  });

  it("follows Windows only when asked to", () => {
    expect(resolveTheme("system", true)).toBe("light");
    expect(resolveTheme("system", false)).toBe("dark");
    expect(resolveTheme("dark", true)).toBe("dark");
    expect(resolveTheme("light", false)).toBe("light");
  });

  it("toggles what is on screen and pins it", () => {
    expect(toggledPref("dark", true)).toBe("light");
    expect(toggledPref("light", false)).toBe("dark");
    expect(toggledPref("system", true)).toBe("dark");
    expect(toggledPref("system", false)).toBe("light");
  });

  it("knows the five accents", () => {
    expect(normalizeAccent("violet")).toBe("violet");
    expect(normalizeAccent("pink")).toBe("ivory");
  });
});
