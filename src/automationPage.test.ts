import { describe, expect, it } from "vitest";
import {
  featureSummaries,
  keepMinimizedFromConfig,
  MODE_LABELS,
  modeScopeLabel,
  modeSettingsPair,
  splitValueLines,
  type SummaryInput,
} from "./automationPage";
import { ACCEPT_MODE_OPTIONS } from "./modeSettings";
import { defaultModeSettings } from "./modeSettings";
// @ts-expect-error Vite supplies the HTML source for the binding checks below.
import html from "../index.html?raw";
// @ts-expect-error Vite supplies the source text for the entry-prompt check below.
import mainSource from "./main.ts?raw";

const page = (html as string).split('id="p-game"')[1].split("<!-- 英雄 -->")[0];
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
      "cfgMasterEnabled", "modeScopeBtn", "modeScopeText", "cfgAutoAccept", "cfgAcceptDelay", "cfgAcceptNotify", "cfgKeepMinimized",
      "cfgAutoPlayAgain", "cfgAutoStartQueue", "cfgAutoQueueSolo", "cfgAutoHonorParty", "cfgAutoAcceptInvites", "cfgInviteGroups",
      "cfgInviteFriends", "inviteSearch", "inviteStatus", "inviteReload", "cfgAutoCard", "cardStrategy", "cardExec",
      "cfgCardDelay", "cfgAutoBench", "cfgBenchDiff", "cfgLockStopBench", "benchExec", "cfgAutoTrade", "thAccept",
      "rejTier", "friendTradePolicy", "cfgAutoChat", "cfgChatOnAccept", "cfgChatOnMine", "msgs", "msgIn", "msgAdd",
      "cfgAutoFf", "cfgFfTime", "btnFfPreview", "cfgFfKillGate", "cfgFfKillDiff", "cfgAutoSpells",
      "cfgManualSnipeMs", "cfgBenchRetryInterval", "cfgStopBenchRemaining", "cfgChatDelay",
      "simMine", "simOffer", "simWho", "verdict",
      "cfgPrimarySpellKey", "cfgDefaultSpellPicker", "cfgRememberSpells", "btnToggleSpellMemList",
      "spellOverrideCountText", "btnResetSpellOverrides", "spellMemList",
    ];
    const ids = [...(html as string).matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    const pageIds = [...page.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    for (const id of bindings) {
      expect(ids.filter((found) => found === id), id).toHaveLength(1);
      expect(pageIds, id).toContain(id);
    }
  });

  it("keeps each timing knob under its own feature", () => {
    const feat = (id: string) => mainList.split(`id="${id}"`)[1].split('<div class="af-feat"')[0];
    const bench = feat("auto-bench").split('id="adv-bench" hidden')[1];
    for (const id of ["cfgManualSnipeMs", "cfgBenchRetryInterval", "cfgStopBenchRemaining"]) expect(bench, id).toContain(`id="${id}"`);
    expect(feat("auto-chat")).toContain('id="cfgChatDelay"');
    expect(feat("auto-trade").split('id="adv-trade" hidden')[1]).toContain('id="simMine"');
    expect(html).not.toContain("advancedTiming");
    expect(html).not.toContain('data-go="auto"');
  });

  it("widens the timing ranges together with config.rs sanitize()", () => {
    const range = (id: string) => {
      const tag = page.match(new RegExp(`<span class="stepper" id="${id}"[^>]*>`))?.[0] ?? "";
      return [tag.match(/data-min="([^"]+)"/)?.[1], tag.match(/data-max="([^"]+)"/)?.[1], tag.match(/data-step="([^"]+)"/)?.[1]];
    };
    expect(range("cfgAcceptDelay")).toEqual(["0", "11", "0.1"]);
    expect(range("cfgCardDelay")).toEqual(["0", "60", "0.1"]);
    expect(range("cfgBenchDiff")).toEqual(["0", "90", "1"]);
    expect(range("thAccept")).toEqual(["0", "90", "1"]);
    expect(range("cfgFfTime")).toEqual(["0", "3600", "5"]);
    expect(range("cfgManualSnipeMs")).toEqual(["50", "1000", "10"]);
    expect(range("cfgBenchRetryInterval")).toEqual(["50", "1000", "10"]);
    expect(range("cfgStopBenchRemaining")).toEqual(["0", "90", "1"]);
    expect(range("cfgChatDelay")).toEqual(["0", "30", "0.1"]);
    expect(range("cfgFfKillDiff")).toEqual(["1", "30", "1"]);
  });

  it("nests the solo switch under the auto-queue row, off by default", () => {
    const queue = mainList.split('id="auto-queue"')[1].split('<div class="af-feat"')[0];
    expect(queue).toContain('aria-controls="pp-queue"');
    expect(queue.split('id="pp-queue"')[1]).toContain('<input type="checkbox" id="cfgAutoQueueSolo"');
    expect(queue).not.toMatch(/id="cfgAutoQueueSolo"[^>]*checked/);
  });

  it("has one mode menu in the title row and none of the removed controls", () => {
    const head = page.split('id="autoBody"')[0];
    expect(head).toContain('id="modeScopeBtn"');
    expect(head).toContain('id="cfgMasterEnabled"');
    expect(head).not.toContain("總開關");
    expect(Object.keys(MODE_LABELS)).toEqual(ACCEPT_MODE_OPTIONS);
    for (const gone of ["cfgModeScope", "autoEditMode", "data-scope-row", "data-scope-toggle", "cfgFfTimeMayhem", "cfgFfLead",
      "cfgFfKillDiffThreshold", "cfgFfSound", "auto-advanced", "auto-nav", "同路人規則", "simIsFriend"]) {
      expect(html, gone).not.toContain(gone);
    }
  });

  it("groups features by the match timeline with no helper text", () => {
    expect(page).not.toMatch(/class="(hint|note|card-desc)"/);
    expect(page).not.toMatch(/僅 ?ARAM|ARAM · Mayhem/);
    const labels = [...mainList.matchAll(/class="af-glabel">([^<]+)</g)].map((m) => m[1]);
    expect(labels).toEqual(["配對", "選角", "遊戲中", "賽後"]);
    const order = [...mainList.matchAll(/<div class="af-feat" id="([^"]+)"/g)].map((m) => m[1]);
    expect(order).toEqual(["auto-invite", "auto-accept", "auto-minimize", "auto-spells", "auto-card", "auto-bench",
      "auto-trade", "auto-chat", "auto-ff", "auto-honor", "auto-again", "auto-queue"]);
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
  ffKillGate: 0,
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
      ffKillGate: 5,
      ffSeconds: 478.75,
      acceptDelay: 2,
    });
    expect(sums.invite).toBe("未選好友");
    expect(sums.card).toBe("最高分 · 只建議");
    expect(sums.ff).toBe("07:58.75 · 落後 5 殺以上");
    expect(featureSummaries({ ...input, friendPolicy: "same_as_stranger" }).trade).toBe("5 分 · 好友照一般規則");
    expect(sums.accept).toBe("2 秒 · 提示音");
    expect(featureSummaries({ ...input, queueSolo: true }).queue).toBe("組排與單排");
  });
});

describe("mode menu label", () => {
  it("lists the chosen modes in menu order, or 無", () => {
    expect(modeScopeLabel(["mayhem", "aram"])).toBe("ARAM、Mayhem");
    expect(modeScopeLabel(["ranked", "normal", "aram"])).toBe("ARAM、一般、積分");
    expect(modeScopeLabel([])).toBe("無");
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
