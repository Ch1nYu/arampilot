import { describe, expect, it } from "vitest";
import {
  featureSummaries,
  keepMinimizedFromConfig,
  modeSettingsPair,
  splitValueLines,
  type SummaryInput,
} from "./automationPage";
import { defaultModeSettings } from "./modeSettings";
// @ts-expect-error Vite supplies the HTML source for the binding checks below.
import html from "../index.html?raw";
// @ts-expect-error Vite supplies the source text for the entry-prompt check below.
import mainSource from "./main.ts?raw";

const page = (html as string).split('id="p-auto"')[1].split("<!-- 英雄 -->")[0];
const mainList = page.split('id="autoSheet"')[0];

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

  it("has exactly one control for every automation binding", () => {
    const bindings = [
      "cfgMasterEnabled", "cfgModeScope", "cfgAutoAccept", "cfgAcceptDelay", "cfgAcceptNotify", "cfgKeepMinimized",
      "cfgAutoPlayAgain", "cfgAutoStartQueue", "cfgAutoQueueSolo", "cfgAutoHonorParty", "cfgAutoAcceptInvites", "cfgInviteGroups",
      "cfgInviteFriends", "inviteSearch", "inviteStatus", "inviteReload", "cfgAutoCard", "cardStrategy", "cardExec",
      "cfgCardDelay", "cfgAutoBench", "cfgBenchDiff", "cfgLockStopBench", "benchExec", "cfgAutoTrade", "thAccept",
      "rejTier", "friendTradePolicy", "cfgAutoChat", "cfgChatOnAccept", "cfgChatOnMine", "msgs", "msgIn", "msgAdd",
      "cfgAutoFf", "cfgFfTime", "cfgFfSound", "cfgFfToast", "cfgFfClip", "cfgFfCooldownReminder", "cfgAutoSpells",
      "cfgPrimarySpellKey", "cfgDefaultSpellPicker", "cfgRememberSpells", "btnToggleSpellMemList",
      "spellOverrideCountText", "btnResetSpellOverrides", "spellMemList",
    ];
    const ids = [...(html as string).matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    const pageIds = [...page.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    for (const id of bindings) {
      expect(ids.filter((found) => found === id), id).toHaveLength(1);
      expect(pageIds, id).toContain(id);
    }
    // Timing knobs live on the settings page; the trade check on the hero page.
    for (const id of ["cfgManualSnipeMs", "cfgBenchRetryInterval", "cfgStopBenchRemaining", "cfgChatDelay"]) {
      expect(pageIds, id).not.toContain(id);
      expect(ids.filter((found) => found === id), id).toHaveLength(1);
    }
    for (const id of ["simMine", "simOffer", "simIsFriend", "verdict"]) {
      expect(pageIds, id).not.toContain(id);
      expect(ids, id).toContain(id);
    }
    expect(html).toContain('data-go="auto" data-auto-target="auto-spells"');
  });

  it("nests the solo switch under the auto-queue row, off by default", () => {
    const queue = mainList.split('id="auto-queue"')[1].split('<div class="af-feat"')[0];
    expect(queue).toContain('aria-controls="pp-queue"');
    expect(queue.split('id="pp-queue"')[1]).toContain('<input type="checkbox" id="cfgAutoQueueSolo"');
    expect(queue).not.toMatch(/id="cfgAutoQueueSolo"[^>]*checked/);
  });

  it("has one mode control, six chips, and none of the removed controls", () => {
    expect(page.match(/id="cfgModeScope"/g)).toHaveLength(1);
    const chips = [...page.split('id="cfgModeScope"')[1].split("</div>")[0].matchAll(/data-v="([^"]+)"/g)].map((m) => m[1]);
    expect(chips).toEqual(["aram", "mayhem", "normal", "arena", "other", "ranked"]);
    for (const gone of ["autoEditMode", "data-scope-row", "data-scope-toggle", "cfgFfTimeMayhem", "cfgFfLead",
      "cfgFfKillDiffThreshold", "auto-advanced", "auto-nav", 'type="range"']) {
      expect(html, gone).not.toContain(gone);
    }
  });

  it("puts party invites above the mode chips and every mode-governed group below", () => {
    const [aboveChips, belowChips] = mainList.split('id="cfgModeScope"');
    expect(aboveChips).toContain('id="cfgAutoAcceptInvites"');
    for (const id of ["auto-before", "auto-select", "auto-game", "auto-after"]) {
      expect(aboveChips, id).not.toContain(`id="${id}"`);
      expect(belowChips, id).toContain(`id="${id}"`);
    }
  });

  it("has no helper text or effective-mode tags, and 積分 only as a chip", () => {
    expect(page).not.toMatch(/class="(hint|note|card-desc)"/);
    expect(page).not.toMatch(/僅 ?ARAM|ARAM · Mayhem/);
    expect(page.match(/積分|ranked/g)).toEqual(["ranked", "積分"]);
    expect(page).not.toMatch(/\stitle="/);
    const labels = [...mainList.matchAll(/class="af-glabel">([^<]+)</g)].map((m) => m[1]);
    expect(labels).toEqual(["組隊", "配對前", "選角", "遊戲中", "賽後"]);
  });

  it("gives every feature row a switch, and rows with parameters a chevron bound to them", () => {
    const feats = mainList.split('<div class="af-feat"').slice(1);
    expect(feats).toHaveLength(12);
    for (const feat of feats) {
      const id = feat.match(/^ id="([^"]+)"/)?.[1] ?? "";
      expect(feat, id).toMatch(/class="sw"><input type="checkbox"/);
      const chev = feat.match(/aria-controls="(pp-[^"]+)"/)?.[1];
      if (feat.includes("data-toggle")) {
        expect(chev, id).toBeDefined();
        expect(feat, id).toContain(`id="${chev}" hidden`);
        expect(feat, id).toContain('aria-expanded="false"');
      } else {
        expect(chev, id).toBeUndefined();
        expect(feat, id).toContain("af-chev-sp");
      }
    }
  });
});

const input: SummaryInput = {
  acceptDelay: 0.6,
  acceptNotify: "sound",
  inviteGroups: 2,
  invitePeople: 5,
  primaryKey: "D",
  secondaryName: "雪球",
  cardStrategy: "highest_score",
  cardAuto: true,
  benchDiff: 2,
  benchAuto: true,
  tradeDiff: 5,
  friendPolicy: "auto_accept",
  chatCount: 3,
  ffSeconds: 479,
  ffSound: true,
  ffToast: false,
  ffClip: false,
  queueSolo: false,
};

describe("feature summaries", () => {
  it("shows the current values instead of helper text", () => {
    expect(featureSummaries(input)).toEqual({
      accept: "0.6 秒 · 提示音",
      invite: "2 組 · 5 人",
      spells: "D 閃現 · 雪球",
      card: "最高分 · 自動選",
      bench: "2 分 · 自動換",
      trade: "5 分 · 好友同意",
      chat: "3 則",
      ff: "07:59 · 提示音",
      queue: "僅組排",
    });
  });

  it("covers empty choices and legacy fractional reminder times", () => {
    const sums = featureSummaries({
      ...input,
      inviteGroups: 0,
      invitePeople: 0,
      cardAuto: false,
      ffSound: false,
      ffSeconds: 478.75,
      acceptDelay: 2,
    });
    expect(sums.invite).toBe("未選好友");
    expect(sums.card).toBe("最高分 · 只建議");
    expect(sums.ff).toBe("07:58.75 · 無提示");
    expect(sums.accept).toBe("2 秒 · 提示音");
    expect(featureSummaries({ ...input, queueSolo: true }).queue).toBe("組排與單排");
  });
});

describe("upgrade dialogs", () => {
  it("lists only the ARAM / Mayhem values that differ", () => {
    const aram = defaultModeSettings();
    expect(splitValueLines(aram, { ...aram }, "08:00", "08:00")).toEqual([]);
    const mayhem = { ...aram, auto_card_execute: true, trade_reject_tiers: [] };
    expect(splitValueLines(aram, mayhem, "08:00", "07:30")).toEqual([
      "選卡執行：ARAM 只建議 ／ Mayhem 自動",
      "絕不換出：ARAM 本命 ／ Mayhem 不限",
      "投降提醒時間：ARAM 08:00 ／ Mayhem 07:30",
    ]);
  });

  it("never asks to unify the mode row when the page opens", () => {
    // The backend folds legacy per-feature modes into the row on load, so the
    // only entry prompt left is the ARAM / Mayhem value split.
    const src = mainSource as string;
    expect(src).not.toContain("統一自動化模式");
    expect(src.match(/choiceDialog\(/g)).toHaveLength(1);
    expect(src).toContain('choiceDialog("ARAM 與 Mayhem 的設定不同"');
  });
});
