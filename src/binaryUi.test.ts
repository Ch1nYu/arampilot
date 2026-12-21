import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => true) }));
vi.mock("./logs", () => ({ addLog: vi.fn(), pad2: (n: number) => String(n).padStart(2, "0") }));

import { binaryAct, binaryQuestion, undoBinary } from "./binaryUi";
import { canUndoRanking, clearRankingHistory, initRankingStore } from "./rankingStore";
import { state } from "./state";

const store = new Map<string, string>();

beforeEach(() => {
  vi.stubGlobal("document", { getElementById: () => null, querySelector: () => null });
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
  });
  store.clear();
  initRankingStore({
    render: () => {},
    save: () => {},
    saveNow: async () => true,
    flush: async () => {},
    cancelDrag: () => {},
    toast: () => {},
  });
  clearRankingHistory();
  state.rankingSaves = [{ id: "a", name: "主排序", items: [] }];
  state.activeRankingSave = "a";
});

const order = () => state.profileList.filter((c) => c.t === "本命").map((c) => c.id).join(",");

describe("排順序 with the shared undo", () => {
  it("keeps range-only answers local and makes a reorder one ranking edit that undo walks back through", () => {
    state.profileList = [
      { id: 101, n: "a", t: "本命", f: "" },
      { id: 102, n: "b", t: "本命", f: "" },
      { id: 103, n: "c", t: "本命", f: "" },
    ];
    expect(binaryQuestion()).toEqual({ challenger: 102, pivot: 101 });

    // 101 stays first: 102 locks in place, the order does not change, nothing to undo globally.
    binaryAct("pivot");
    expect(order()).toBe("101,102,103");
    expect(canUndoRanking()).toBe(false);
    expect(binaryQuestion()).toEqual({ challenger: 103, pivot: 101 });

    // 103 beats 101 and goes to the top: the tier is reordered as one undoable edit.
    binaryAct("challenger");
    expect(order()).toBe("103,101,102");
    expect(canUndoRanking()).toBe(true);
    expect(binaryQuestion()).toBeNull();

    // ⌫ past the reorder undoes the ranking edit and the same question comes back.
    undoBinary();
    expect(order()).toBe("101,102,103");
    expect(binaryQuestion()).toEqual({ challenger: 103, pivot: 101 });

    // One more ⌫ takes back the range-only answer.
    undoBinary();
    expect(binaryQuestion()).toEqual({ challenger: 102, pivot: 101 });
  });
});
