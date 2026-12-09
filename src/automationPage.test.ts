import { describe, expect, it } from "vitest";
import { modeSettingsPair, minimizeSwitchState } from "./automationPage";
import { defaultModeSettings } from "./modeSettings";
// @ts-expect-error Vite supplies the HTML source for the binding checks below.
import html from "../index.html?raw";

describe("automation compatibility", () => {
  it("keeps distinct ARAM and Mayhem settings and copies a legacy single mode", () => {
    const aram = { ...defaultModeSettings(), stop_bench_remaining_sec: 8 };
    const mayhem = { ...defaultModeSettings(), stop_bench_remaining_sec: 13, auto_card_execute: true };
    expect(modeSettingsPair(aram, mayhem)).toEqual({ aram, mayhem });

    const legacy = modeSettingsPair(aram);
    expect(legacy).toEqual({ aram, mayhem: aram });
    legacy.aram.stop_bench_remaining_sec = 24;
    expect(legacy.mayhem.stop_bench_remaining_sec).toBe(8);
  });

  it("shows mixed legacy minimize settings without rewriting either flag", () => {
    expect(minimizeSwitchState(false, false)).toEqual({ checked: false, indeterminate: false });
    expect(minimizeSwitchState(true, true)).toEqual({ checked: true, indeterminate: false });
    expect(minimizeSwitchState(true, false)).toEqual({ checked: true, indeterminate: true });
    expect(minimizeSwitchState(false, true)).toEqual({ checked: true, indeterminate: true });
  });

  it("retains a unique control for every existing automation and summoner spell binding", () => {
    const bindings = [
      "cfgAutoAccept", "cfgAcceptDelay", "acceptModes", "cfgAcceptNotify", "cfgAcceptMinimize",
      "cfgChampSelectMinimize", "cfgAutoPlayAgain", "cfgAutoStartQueue", "cfgAutoHonorParty",
      "cfgAutoAcceptInvites", "cfgInviteGroups", "cfgInviteFriends", "inviteSearch",
      "inviteStatus", "inviteReload", "cfgAutoCard", "cardStrategy", "cfgAutoCardExecute",
      "cfgCardDelay", "cfgAutoBench", "cfgBenchDiff", "cfgLockStopBench", "cfgAutoBenchExecute",
      "cfgManualSnipeMs", "cfgAutoTrade", "thAccept", "rejTier", "friendTradePolicy",
      "cfgAutoChat", "cfgChatTriggers", "msgs", "msgIn", "msgAdd", "msgPreview", "cfgAutoFf",
      "cfgFfTime", "cfgFfLead", "cfgFfMethods", "cfgFfCooldownReminder", "simMine",
      "simOffer", "simIsFriend", "verdict", "cfgAutoSpells", "cfgPrimarySpellKey",
      "cfgDefaultSpellPicker", "cfgRememberSpells", "btnToggleSpellMemList",
      "spellOverrideCountText", "btnResetSpellOverrides", "spellMemList",
    ];
    const page = (html as string).split('id="p-auto"')[1].split("<!-- 英雄 -->")[0];
    const ids = [...page.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    for (const id of bindings) expect(ids.filter((found) => found === id), id).toHaveLength(1);
    for (const [, gate] of page.matchAll(/data-gate="([^"]+)"/g)) expect(ids, gate).toContain(gate);
    expect(page).not.toContain('id="acceptOtherMode"');
    expect(page).toContain('id="cfgFfTimeMayhem"');
    expect(html).toContain('data-go="auto" data-auto-target="auto-spells"');
  });
});
