import { describe, expect, it } from "vitest";
import {
  defaultModeSettings,
  normalizeAcceptModes,
  normalizeModeScope,
  normalizeModeSettings,
  normalizeOverrides,
  rowModes,
  toggleScopeMode,
  rejectTiersToValue,
  richerProfile,
} from "./modeSettings";
import type { ModeSettings, ProfileItemConfig } from "./types";

/** Hand-edited config files reach us with any shape, so the tests cast through unknown. */
const rawSettings = (value: Record<string, unknown>) => value as unknown as ModeSettings;
const champ = (id: number, tier: string): ProfileItemConfig => ({ id, name: `#${id}`, tier, flag: "" });

describe("normalizeModeSettings", () => {
  it("returns the defaults when the config has no settings at all", () => {
    expect(normalizeModeSettings(undefined)).toEqual(defaultModeSettings());
  });

  it("waits 2.5 s by default but keeps a saved card delay", () => {
    expect(defaultModeSettings().card_select_delay_sec).toBe(2.5);
    expect(normalizeModeSettings(rawSettings({ card_select_delay_sec: 1.2 })).card_select_delay_sec).toBe(1.2);
  });

  it("keeps valid fields and falls back per field for garbage types", () => {
    const d = defaultModeSettings();
    const s = normalizeModeSettings(
      rawSettings({
        auto_card_select: false,
        card_select_delay_sec: "soon",
        card_select_strategy: "",
        auto_bench_swap: 1,
        bench_diff_threshold: 25,
        trade_reject_tiers: ["本命", 7, "愛角"],
        friend_trade_policy: "auto",
      })
    );
    expect(s.auto_card_select).toBe(false);
    expect(s.card_select_delay_sec).toBe(d.card_select_delay_sec);
    expect(s.card_select_strategy).toBe(d.card_select_strategy);
    expect(s.auto_bench_swap).toBe(d.auto_bench_swap);
    expect(s.bench_diff_threshold).toBe(25);
    expect(s.trade_reject_tiers).toEqual(["本命", "愛角"]);
    expect(s.friend_trade_policy).toBe("auto");
  });

  it("falls back for an unsupported default secondary spell", () => {
    const d = defaultModeSettings();
    expect(normalizeModeSettings(rawSettings({ default_secondary_spell: 999 })).default_secondary_spell).toBe(
      d.default_secondary_spell
    );
  });
});

describe("normalizeAcceptModes", () => {
  it("migrates the legacy default", () => {
    expect(normalizeAcceptModes(["ARAM", "TFT", "Mayhem", 7])).toEqual(["aram", "mayhem"]);
  });

  it("migrates legacy 其他 to normal, arena and other", () => {
    expect(normalizeAcceptModes(["其他"])).toEqual(["normal", "arena", "other"]);
    expect(normalizeAcceptModes(["Mayhem", "其他", "ARAM"])).toEqual(["aram", "mayhem", "normal", "arena", "other"]);
  });

  it("falls back to aram and mayhem when nothing survives", () => {
    expect(normalizeAcceptModes([])).toEqual(["aram", "mayhem"]);
    expect(normalizeAcceptModes(["TFT"])).toEqual(["aram", "mayhem"]);
    expect(normalizeAcceptModes(undefined)).toEqual(["aram", "mayhem"]);
    expect(normalizeAcceptModes(["custom"])).toEqual(["aram", "mayhem"]);
    expect(normalizeAcceptModes(["ranked", "custom"])).toEqual(["ranked"]);
  });

  it("prefers new ids over the legacy mirror, keeps ranked and drops custom", () => {
    expect(normalizeAcceptModes(["normal", "其他"])).toEqual(["normal"]);
    expect(normalizeAcceptModes(["other", "ranked", "aram", "custom", "ARAM"])).toEqual(["aram", "other", "ranked"]);
  });
});

describe("rejectTiersToValue", () => {
  it("maps the tier list onto the segmented value", () => {
    expect(rejectTiersToValue([])).toBe("");
    expect(rejectTiersToValue(["本命"])).toBe("本命");
    expect(rejectTiersToValue(["本命", "愛角"])).toBe("本命愛角");
  });
});

describe("richerProfile", () => {
  it("prefers the profile with more classified entries", () => {
    const aram = [champ(1, "本命")];
    const mayhem = [champ(2, "順手"), champ(3, "封印")];
    expect(richerProfile(aram, mayhem)).toBe(mayhem);
    expect(richerProfile(mayhem, aram)).toBe(mayhem);
  });

  it("breaks a tie on the number of 本命", () => {
    const aram = [champ(1, "本命"), champ(2, "順手"), champ(3, "未分類")];
    const mayhem = [champ(4, "本命"), champ(5, "本命"), champ(6, "未分類")];
    expect(richerProfile(aram, mayhem)).toBe(mayhem);
    expect(richerProfile(mayhem, aram)).toBe(mayhem);
  });

  it("falls back to the ARAM profile when nothing decides", () => {
    const aram = [champ(1, "未分類")];
    const mayhem = [champ(2, "未分類")];
    expect(richerProfile(aram, mayhem)).toBe(aram);
    expect(richerProfile(aram, [])).toBe(aram);
  });
});

describe("mode scope", () => {
  it("defaults a config without mode_scope to ARAM + Mayhem", () => {
    expect(normalizeModeScope({})).toEqual({ mode_scope: ["aram", "mayhem"], feature_mode_overrides: {} });
  });

  it("keeps pending legacy rules and drops custom and unknown rows", () => {
    const state = normalizeModeScope({
      mode_scope: ["other", "aram", "custom", "aram"],
      feature_mode_overrides: {
        auto_accept: ["custom"],
        bogus: ["aram"],
        auto_start_queue: ["normal", "other"],
        champ_select: ["aram", "mayhem", "normal"],
      },
    });
    expect(state).toEqual({
      mode_scope: ["aram", "other"],
      feature_mode_overrides: { auto_start_queue: ["normal"], champ_select: ["aram", "mayhem"] },
    });
    expect(rowModes(state, "champ_select")).toEqual(["aram", "mayhem"]);
    expect(rowModes(state, "ff_reminder")).toEqual(["aram"]);
    expect(rowModes(state, "auto_play_again")).toEqual(["aram", "other"]);
  });

  it("drops overrides equal to the mode row within what the row supports", () => {
    const scope = ["aram", "mayhem", "normal", "arena", "other"];
    expect(normalizeOverrides({ auto_honor_party: ["aram", "mayhem", "normal", "arena"] }, scope)).toEqual({});
    expect(normalizeOverrides({ ff_reminder: ["aram", "mayhem"] }, scope)).toEqual({});
    expect(normalizeOverrides({ auto_play_again: [] }, scope)).toEqual({});
  });

  it("toggling a mode chip removes legacy rules that now match it", () => {
    let state = normalizeModeScope({ mode_scope: ["aram", "mayhem"], feature_mode_overrides: { auto_accept: ["aram", "mayhem", "normal"] } });
    state = toggleScopeMode(state, "normal");
    expect(state).toEqual({ mode_scope: ["aram", "mayhem", "normal"], feature_mode_overrides: {} });
    expect(toggleScopeMode(state, "custom")).toBe(state);
  });

  it("toggles the 積分 chip, which only reaches auto accept and minimize", () => {
    let state = normalizeModeScope({ mode_scope: ["aram", "mayhem"], feature_mode_overrides: {} });
    expect(state.mode_scope).not.toContain("ranked");
    state = toggleScopeMode(state, "ranked");
    expect(state.mode_scope).toEqual(["aram", "mayhem", "ranked"]);
    expect(rowModes(state, "auto_accept")).toContain("ranked");
    expect(rowModes(state, "minimize_client")).toContain("ranked");
    for (const row of ["auto_play_again", "auto_honor_party", "auto_start_queue", "champ_select", "ff_reminder"] as const) {
      expect(rowModes(state, row), row).not.toContain("ranked");
    }
    state = toggleScopeMode(state, "ranked");
    expect(state.mode_scope).toEqual(["aram", "mayhem"]);
  });
});
