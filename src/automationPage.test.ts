import { describe, expect, it } from "vitest";
import { keepMinimizedFromConfig, modeSettingsPair } from "./automationPage";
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

  it("shows the single keep-minimized switch on when either stored flag is on", () => {
    expect(keepMinimizedFromConfig(false, false)).toBe(false);
    expect(keepMinimizedFromConfig(undefined, undefined)).toBe(false);
    expect(keepMinimizedFromConfig(true, true)).toBe(true);
    expect(keepMinimizedFromConfig(true, false)).toBe(true);
    expect(keepMinimizedFromConfig(false, true)).toBe(true);
  });

  it("retains a unique control for every existing automation and summoner spell binding", () => {
    const bindings = [
      "cfgAutoAccept", "cfgAcceptDelay", "cfgModeScope", "cfgAcceptNotify", "cfgKeepMinimized",
      "autoEditMode", "cfgAutoPlayAgain", "cfgAutoStartQueue", "cfgAutoHonorParty",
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

  const page = (html as string).split('id="p-auto"')[1].split("<!-- 英雄 -->")[0];
  const section = (id: string) => page.split(`id="${id}"`)[1].split('<section class="auto-section')[0];

  it("puts the global mode row in the header and the edit mode in champ select", () => {
    const head = page.split('<nav class="auto-nav"')[0];
    expect(head).toContain('id="cfgModeScope"');
    expect(head).not.toContain('id="autoEditMode"');
    expect(section("auto-select")).toContain('id="autoEditMode"');
    const chips = [...head.split('id="cfgModeScope"')[1].split("</span>")[0].matchAll(/data-v="([^"]+)"/g)].map((m) => m[1]);
    expect(chips).toEqual(["aram", "mayhem", "normal", "arena", "other"]);
  });

  it("keeps pre-match and post-game free of hint text, ranked chips and the timing fold", () => {
    for (const id of ["auto-before", "auto-after"]) {
      const body = section(id);
      expect(body, id).not.toContain('class="hint"');
      expect(body, id).not.toContain("auto-advanced");
      expect(body, id).not.toMatch(/僅 ?ARAM|只在 ARAM|積分|ranked/);
    }
    expect(page.split('<nav class="auto-nav"')[0]).not.toMatch(/積分|class="hint"/);
  });

  it("gives every override toggle its own collapsed chip panel", () => {
    const rows = [...page.matchAll(/data-scope-toggle="([^"]+)"/g)].map((m) => m[1]);
    expect(rows).toEqual(["auto_accept", "minimize_client", "auto_honor_party", "auto_play_again", "auto_start_queue"]);
    for (const row of rows) {
      expect(page, row).toContain(`aria-controls="scope-${row}"`);
      expect(page, row).toMatch(new RegExp(`id="scope-${row}" hidden><span class="chk scope-chips" data-scope-row="${row}"`));
    }
    expect(page).toMatch(/id="g-invite-panel" hidden/);
  });
});
