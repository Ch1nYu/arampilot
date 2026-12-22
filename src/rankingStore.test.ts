import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("./logs", () => ({ addLog: vi.fn(), pad2: (n: number) => String(n).padStart(2, "0") }));

import {
  addSave,
  adoptLoadedSaves,
  canUndoRanking,
  clearRankingHistory,
  deleteSave,
  editRanking,
  initRankingStore,
  redoRanking,
  restoreVersion,
  savesForConfig,
  snapshotNow,
  switchSave,
  undoRanking,
} from "./rankingStore";
import { eloMap, pkComparisonsMap, replaceWeights } from "./rankingWeights";
import { state } from "./state";

const calls: string[] = [];
const deps = {
  render: vi.fn(() => calls.push("render")),
  save: vi.fn(() => calls.push("save")),
  saveNow: vi.fn(async () => {
    calls.push("saveNow");
    return true;
  }),
  flush: vi.fn(async () => {
    calls.push("flush");
  }),
  cancelDrag: vi.fn(() => calls.push("cancelDrag")),
  toast: vi.fn(),
};

function order(): string {
  return state.profileList.map((c) => `${c.id}${c.t}${c.f ? ":" + c.f : ""}`).join(" ");
}

function pushes(): { saveId: string; reason: string; note: string; items: { id: number; tier: string }[] }[] {
  return invokeMock.mock.calls.filter(([cmd]) => cmd === "push_ranking_version").map(([, args]) => args);
}

beforeEach(() => {
  calls.length = 0;
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string) => {
    calls.push(`invoke:${cmd}`);
    return cmd === "push_ranking_version" ? true : undefined;
  });
  for (const fn of Object.values(deps)) fn.mockClear();
  initRankingStore(deps);
  clearRankingHistory();
  state.profileList = [
    { id: 1, n: "安妮", t: "本命", f: "", secSpell: 4 },
    { id: 2, n: "歐拉夫", t: "愛角", f: "lock" },
    { id: 3, n: "加里歐", t: "未分類", f: "" },
  ];
  replaceWeights(eloMap, { 1: 1700, 2: 1650 });
  replaceWeights(pkComparisonsMap, { 1: 12, 2: 7 });
  state.rankingSaves = [
    { id: "a", name: "主力", items: [] },
    {
      id: "b",
      name: "實驗",
      items: [
        { id: 3, name: "加里歐", tier: "本命", flag: "give", elo: 1800, matches: 3 },
        { id: 1, name: "安妮", tier: "封印", flag: "" },
      ],
    },
  ];
  state.activeRankingSave = "a";
  state.rankingSaves[0].items = snapshotNow().items;
});

describe("undo unit", () => {
  it("takes back order, tier, flag and weights together, and redo puts them back", () => {
    editRanking("已把歐拉夫移到本命", () => {
      const olaf = state.profileList.splice(1, 1)[0];
      olaf.t = "本命";
      olaf.f = "";
      state.profileList.unshift(olaf);
      eloMap[2] = 1500;
    });
    expect(order()).toBe("2本命 1本命 3未分類");
    expect(deps.save).toHaveBeenCalledTimes(1);
    expect(deps.toast).toHaveBeenLastCalledWith("已把歐拉夫移到本命", "undo");

    undoRanking();
    expect(order()).toBe("1本命 2愛角:lock 3未分類");
    expect(eloMap[2]).toBe(1650);
    expect(pkComparisonsMap[1]).toBe(12);
    // The remembered secondary spell is not part of the ranking and survives undo.
    expect(state.profileList[0].secSpell).toBe(4);
    expect(deps.toast).toHaveBeenLastCalledWith("已復原：已把歐拉夫移到本命", "redo");
    // The active save follows the working ranking.
    expect(state.rankingSaves[0].items.map((i) => i.id)).toEqual([1, 2, 3]);

    redoRanking();
    expect(order()).toBe("2本命 1本命 3未分類");
    expect(eloMap[2]).toBe(1500);
  });

  it("records nothing when the edit changed nothing", () => {
    expect(editRanking("沒事", () => {})).toBe(false);
    expect(canUndoRanking()).toBe(false);
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.toast).not.toHaveBeenCalled();
  });

  it("drops a drag in progress before applying an undo step", () => {
    editRanking("改標記", () => (state.profileList[0].f = "give"));
    calls.length = 0;
    undoRanking();
    expect(calls.indexOf("cancelDrag")).toBeLessThan(calls.indexOf("render"));
  });
});

describe("save switching", () => {
  it("loads the target save, keeps the one left behind, and is undoable", () => {
    expect(switchSave("b")).toBe(true);
    expect(state.activeRankingSave).toBe("b");
    expect(order()).toBe("3本命:give 1封印 2未分類");
    expect(eloMap).toEqual({ 3: 1800 });
    expect(deps.saveNow).toHaveBeenCalledTimes(1);
    // A version of the save being left, named after where the user went.
    expect(pushes()).toMatchObject([{ saveId: "a", reason: "switch", note: "實驗" }]);
    expect(pushes()[0].items.map((i) => i.id)).toEqual([1, 2, 3]);

    undoRanking();
    expect(state.activeRankingSave).toBe("a");
    expect(order()).toBe("1本命 2愛角:lock 3未分類");
    expect(eloMap).toEqual({ 1: 1700, 2: 1650 });
    // Save b still holds what it showed when the user switched back.
    expect(state.rankingSaves[1].items.map((i) => `${i.id}${i.tier}`)).toEqual(["3本命", "1封印", "2未分類"]);
  });

  it("new save copies the current ranking and undo goes back to the old save", () => {
    const id = addSave();
    expect(id).not.toBeNull();
    expect(state.activeRankingSave).toBe(id);
    expect(state.rankingSaves).toHaveLength(3);
    expect(state.rankingSaves[2].name).toBe("存檔 1");
    expect(order()).toBe("1本命 2愛角:lock 3未分類");
    undoRanking();
    expect(state.activeRankingSave).toBe("a");
  });
});

describe("config output", () => {
  it("writes the working ranking, weights included, as the active save", () => {
    state.profileList[2].t = "順手";
    const saves = savesForConfig();
    expect(saves[0].items).toEqual([
      { id: 1, name: "安妮", tier: "本命", flag: "", elo: 1700, matches: 12 },
      { id: 2, name: "歐拉夫", tier: "愛角", flag: "lock", elo: 1650, matches: 7 },
      { id: 3, name: "加里歐", tier: "順手", flag: "" },
    ]);
    expect(saves[1].items[0]).toEqual({ id: 3, name: "加里歐", tier: "本命", flag: "give", elo: 1800, matches: 3 });
  });

  it("keeps an old manual save that differs from the working ranking as a migrate version", () => {
    state.rankingSaves[0].items = [{ id: 2, name: "歐拉夫", tier: "本命", flag: "" }];
    adoptLoadedSaves();
    expect(pushes()).toMatchObject([{ saveId: "a", reason: "migrate" }]);
    expect(pushes()[0].items.map((i) => i.id)).toEqual([2]);
    expect(state.rankingSaves[0].items.map((i) => i.id)).toEqual([1, 2, 3]);
  });

  it("does not take a migrate version when the save already matches", () => {
    adoptLoadedSaves();
    expect(pushes()).toEqual([]);
  });
});

describe("version restore", () => {
  const version = [
    { id: 3, name: "加里歐", tier: "本命", flag: "" },
    { id: 2, name: "歐拉夫", tier: "封印", flag: "", elo: 1400, matches: 2 },
  ];

  it("drops the drag and lands the pending autosave before reading the version", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      calls.push(`invoke:${cmd}`);
      return cmd === "read_ranking_version" ? version : true;
    });
    await expect(restoreVersion("20261220-101010", "20261220-101010")).resolves.toBe(true);
    const read = calls.indexOf("invoke:read_ranking_version");
    expect(calls.indexOf("cancelDrag")).toBeLessThan(calls.indexOf("flush"));
    expect(calls.indexOf("flush")).toBeLessThan(read);
    expect(calls.lastIndexOf("saveNow")).toBeGreaterThan(read);
    expect(invokeMock).not.toHaveBeenCalledWith("restore_config_backup", expect.anything());

    expect(order()).toBe("3本命 2封印 1未分類");
    expect(eloMap).toEqual({ 2: 1400 });
    // The ranking it replaced is kept as a version, and the restore is one undo step.
    expect(pushes()).toMatchObject([{ saveId: "a", reason: "restore" }]);
    expect(pushes()[0].items.map((i) => i.id)).toEqual([1, 2, 3]);
    undoRanking();
    expect(order()).toBe("1本命 2愛角:lock 3未分類");
    expect(eloMap).toEqual({ 1: 1700, 2: 1650 });
  });

  it("gives up when the user switched saves while the version was read", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "read_ranking_version") state.activeRankingSave = "b";
      return cmd === "read_ranking_version" ? version : true;
    });
    await expect(restoreVersion("v", "20261220-101010")).resolves.toBe(false);
    expect(order()).toBe("1本命 2愛角:lock 3未分類");
    expect(canUndoRanking()).toBe(false);
  });

  it("does nothing when the version equals the working ranking", async () => {
    const same = snapshotNow().items;
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "read_ranking_version" ? same : true));
    await expect(restoreVersion("v", "20261220-101010")).resolves.toBe(false);
    expect(canUndoRanking()).toBe(false);
    expect(deps.toast).toHaveBeenLastCalledWith("目前就是這個版本", null);
  });
});

describe("delete", () => {
  it("hands the active save over, clears undo and removes its versions", async () => {
    editRanking("改標記", () => (state.profileList[0].f = "give"));
    expect(canUndoRanking()).toBe(true);
    await expect(deleteSave("a")).resolves.toBe(true);
    expect(state.rankingSaves.map((s) => s.id)).toEqual(["b"]);
    expect(state.activeRankingSave).toBe("b");
    expect(order()).toBe("3本命:give 1封印 2未分類");
    expect(canUndoRanking()).toBe(false);
    expect(deps.saveNow).toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith("delete_ranking_versions", { saveId: "a" });
  });

  it("refuses to delete the last save", async () => {
    state.rankingSaves = [state.rankingSaves[0]];
    await expect(deleteSave("a")).resolves.toBe(false);
  });
});

describe("delete that could not be saved", () => {
  it("keeps the version history and does not report success", async () => {
    deps.saveNow.mockResolvedValueOnce(false);
    await deleteSave("b");
    // config.json still holds the save, so it is back after a restart.
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).not.toContain("delete_ranking_versions");
    expect(deps.toast).not.toHaveBeenCalled();
  });
});
