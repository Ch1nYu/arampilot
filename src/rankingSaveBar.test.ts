import { beforeEach, describe, expect, it, vi } from "vitest";

const backupBeforeBulkEdit = vi.fn(async (_reason: string, _what: string) => true);
const invoke = vi.fn(async () => undefined);
const confirmDialog = vi.fn(async (_title: string, _body: string, _ok: string) => true);
const choiceDialog = vi.fn(async (_title: string, _body: string, _options: unknown[]) => "discard");
const saveConfigImmediate = vi.fn(async () => true);

vi.mock("./backup", () => ({ backupBeforeBulkEdit, backupStamp: () => "20261125-000000" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./dialogs", () => ({ confirmDialog, choiceDialog, promptDialog: vi.fn() }));
vi.mock("./logs", () => ({ addLog: vi.fn() }));
vi.mock("./battle", () => ({
  draftVotes: 0,
  eloMap: {},
  pkComparisonsMap: {},
  replaceWeights: (target: Record<number, number>, next: Record<number, number>) => {
    for (const k of Object.keys(target)) delete target[+k];
    Object.assign(target, next);
  },
  resetDraft: vi.fn(),
  resetFlashState: vi.fn(),
  syncBattlePool: vi.fn(),
  syncFlashPool: vi.fn(),
}));

const { initRankingSaveBar, renderRankingSaveBar } = await import("./rankingSaveBar");
const { state } = await import("./state");

type Handler = (e?: unknown) => void;
function fire(id: string, event?: unknown): Promise<void> {
  const handlers: Record<string, Handler> = {};
  (globalThis as { document?: unknown }).document = {
    getElementById: (id: string) => ({
      addEventListener: (_type: string, fn: Handler) => {
        handlers[id] = fn;
      },
    }),
  };
  initRankingSaveBar({ renderTiers: vi.fn(), saveConfigImmediate });
  (globalThis as { document?: unknown }).document = { getElementById: () => null };
  handlers[id](event);
  return new Promise((r) => setTimeout(r, 0));
}
const clickDelete = () => fire("btnRankSaveDelete");
const switchTo = (id: string) => fire("rankSaveSelect", { target: { value: id } });

describe("throwing unsaved ranking edits away", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // On screen: A moved to 順手, never saved into "tmp".
    state.profileList = [{ id: 1, n: "A", t: "順手", f: "" }];
    state.rankingSaves = [
      { id: "a", name: "tmp", items: [{ id: 1, name: "A", tier: "封印", flag: "" }] },
      { id: "b", name: "main", items: [{ id: 1, name: "A", tier: "愛角", flag: "" }] },
    ];
    state.activeRankingSave = "a";
  });

  it("backs the edits up before 不儲存，直接切換 and says they will be dropped", async () => {
    await switchTo("b");
    expect(choiceDialog.mock.calls[0][1]).toContain("會捨棄");
    expect(saveConfigImmediate.mock.invocationCallOrder[0]).toBeLessThan(
      backupBeforeBulkEdit.mock.invocationCallOrder[0]
    );
    expect(backupBeforeBulkEdit).toHaveBeenCalledWith("discard-ranking", expect.any(String));
    expect(state.activeRankingSave).toBe("b");
    expect(state.profileList[0].t).toBe("愛角");
  });

  it("stays put with the edits when that backup fails", async () => {
    backupBeforeBulkEdit.mockResolvedValueOnce(false);
    await switchTo("b");
    expect(state.activeRankingSave).toBe("a");
    expect(state.profileList[0].t).toBe("順手");
  });

  it("needs no backup when the edits are saved before switching", async () => {
    choiceDialog.mockResolvedValueOnce("save");
    await switchTo("b");
    expect(backupBeforeBulkEdit).not.toHaveBeenCalled();
    expect(state.rankingSaves[0].items[0].tier).toBe("順手");
  });

  it("backs them up before 還原 and before deleting the save they sit on", async () => {
    await fire("btnRankSaveRevert");
    expect(backupBeforeBulkEdit).toHaveBeenCalledTimes(1);
    expect(state.profileList[0].t).toBe("封印");

    state.profileList = [{ id: 1, n: "A", t: "順手", f: "" }];
    await clickDelete();
    expect(backupBeforeBulkEdit).toHaveBeenCalledTimes(2);
    expect(state.rankingSaves.map((s) => s.id)).toEqual(["b"]);
  });
});

describe("deleting a ranking save", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.profileList = [{ id: 1, n: "A", t: "本命", f: "" }];
    state.rankingSaves = [
      { id: "a", name: "tmp", items: [{ id: 1, name: "A", tier: "本命", flag: "" }] },
      { id: "b", name: "main", items: [{ id: 1, name: "A", tier: "愛角", flag: "" }] },
    ];
    state.activeRankingSave = "a";
  });

  it("removes the save without writing a backup", async () => {
    await clickDelete();
    expect(state.rankingSaves.map((s) => s.id)).toEqual(["b"]);
    expect(state.activeRankingSave).toBe("b");
    expect(backupBeforeBulkEdit).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("backup_config_snapshot", expect.anything());
    expect(confirmDialog.mock.calls[0][1]).toContain("無法復原");
  });

  it("keeps the save when the user cancels", async () => {
    confirmDialog.mockResolvedValueOnce(false);
    await clickDelete();
    expect(state.rankingSaves.map((s) => s.id)).toEqual(["a", "b"]);
  });
});

describe("renderRankingSaveBar", () => {
  beforeEach(() => {
    state.profileList = [{ id: 1, n: "A", t: "本命", f: "" }];
    state.rankingSaves = [
      { id: "a", name: "main", items: [{ id: 1, name: "A", tier: "本命", flag: "" }] },
    ];
    state.activeRankingSave = "a";
  });

  it("keeps revert visible and toggles disabled instead of hidden so the bar never shifts", () => {
    const mkBtn = () => {
      const classes = new Set<string>();
      return {
        disabled: false,
        hidden: false,
        classList: {
          toggle: (name: string, force?: boolean) => {
            if (force) classes.add(name);
            else classes.delete(name);
          },
          has: (name: string) => classes.has(name),
        },
      };
    };
    const els = {
      rankSaveSelect: { innerHTML: "", value: "" },
      btnRankSaveDelete: mkBtn(),
      btnRankSaveNew: mkBtn(),
      rankSaveStatus: { hidden: false },
      btnRankSaveSave: mkBtn(),
      btnRankSaveRevert: mkBtn(),
    };
    (globalThis as { document?: unknown }).document = {
      getElementById: (id: string) => els[id as keyof typeof els] ?? null,
    };

    renderRankingSaveBar();
    expect(els.rankSaveStatus.hidden).toBe(true);
    expect(els.btnRankSaveSave.disabled).toBe(true);
    expect(els.btnRankSaveRevert.disabled).toBe(true);
    expect(els.btnRankSaveRevert.hidden).toBe(false);

    state.profileList = [{ id: 1, n: "A", t: "愛角", f: "" }];
    renderRankingSaveBar();
    expect(els.rankSaveStatus.hidden).toBe(false);
    expect(els.btnRankSaveSave.disabled).toBe(false);
    expect(els.btnRankSaveSave.classList.has("primary")).toBe(true);
    expect(els.btnRankSaveRevert.disabled).toBe(false);
    expect(els.btnRankSaveRevert.hidden).toBe(false);
  });
});
