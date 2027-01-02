import { beforeEach, describe, expect, it, vi } from "vitest";
import guide from "./data/mayhem-guide.json";
import type { MatchRecord, PlayerStats } from "./matchHistory";
import { bestBenchId, setHtml } from "./overview";
import { calculateScores } from "./tiers";
import type { TierChampion } from "./types";

describe("setHtml", () => {
  it("leaves the DOM alone when nothing changed, so a pressed button keeps its click", () => {
    const writes: string[] = [];
    const el = { set innerHTML(html: string) { writes.push(html); } } as unknown as HTMLElement;
    for (const html of ["<b>1</b>", "<b>1</b>", "<b>2</b>", "", "", "<b>2</b>"]) setHtml(el, html);
    expect(writes).toEqual(["<b>1</b>", "<b>2</b>", "", "<b>2</b>"]);
  });
});

describe("bestBenchId", () => {
  // 12 champions in 本命 share the 11 scores 90-100: #6 and #7 both get 95.
  const profile: TierChampion[] = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, n: `#${i + 1}`, t: "本命", f: "" }));
  const scores = calculateScores(profile);

  it("suggests the higher ranked champion when scores are equal", () => {
    expect(scores[6]).toBe(scores[7]);
    expect(bestBenchId([7, 6], profile, scores, 40, 10)).toBe(6);
    expect(bestBenchId([6, 7], profile, scores, 40, 10)).toBe(6);
  });

  it("does not suggest an equal score at threshold 0", () => {
    expect(bestBenchId([7], profile, scores, scores[6], 0)).toBeNull();
    expect(bestBenchId([6], profile, scores, scores[7], 0)).toBeNull();
    expect(bestBenchId([5, 6], profile, scores, scores[7], 0)).toBe(5);
  });

  it("skips blocked champions and an unknown hand", () => {
    const blocked = profile.map((c) => (c.id === 1 ? { ...c, f: "nograb" } : c));
    expect(bestBenchId([1, 2], blocked, scores, 40, 10)).toBe(2);
    expect(bestBenchId([1], blocked, scores, 40, 10)).toBeNull();
    expect(bestBenchId([1], profile, scores, null, 0)).toBeNull();
  });
});

/* A DOM small enough to read: it parses the markup the overview writes and supports the few selectors it uses. */

type Listener = (e: any) => void;
const VOID = new Set(["img", "br", "input"]);

class El {
  attrs: Record<string, string> = {};
  children: El[] = [];
  parent: El | null = null;
  style: Record<string, string> = {};
  text = "";
  hidden = false;
  tabIndex = 0;
  open = false;
  writes = 0;
  listeners = new Map<string, Listener[]>();
  constructor(public tag: string) {}
  get className() { return this.attrs.class ?? ""; }
  set className(v: string) { this.attrs.class = v; }
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c: string) => list().includes(c),
      add: (c: string) => { this.className = [...new Set([...list(), c])].join(" "); },
      remove: (c: string) => { this.className = list().filter((x) => x !== c).join(" "); },
      toggle: (c: string, on: boolean) => { this.className = [...list().filter((x) => x !== c), ...(on ? [c] : [])].join(" "); },
    };
  }
  get dataset(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.attrs).filter(([k]) => k.startsWith("data-"))
      .map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()), v]));
  }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  /** Form state, set by the code under test as plain properties. */
  disabled = false;
  checked = false;
  value = "";
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.children = []; this.text = v; }
  set innerHTML(html: string) {
    this.writes += 1;
    this.children.forEach((c) => (c.parent = null));
    this.children = [];
    this.text = "";
    let at: El = this;
    for (const [, close, tag, attrs, text] of html.matchAll(/<(\/?)([a-z0-9]+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>|([^<]+)/g)) {
      if (text !== undefined) { if (text.trim()) at.append(Object.assign(new El("#text"), { text: text.trim() })); continue; }
      if (close) { at = at.parent ?? this; continue; }
      const el = new El(tag);
      for (const [, k, v] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) el.attrs[k] = v ?? "";
      at.append(el);
      if (!VOID.has(tag)) at = el;
    }
  }
  append(el: El) { el.parent = this; this.children.push(el); }
  appendChild(el: El) { this.append(el); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  get isConnected(): boolean { return this === doc.body || !!this.parent?.isConnected; }
  contains(el: El | null): boolean { return !!el && (el === this || this.contains(el.parent)); }
  /* What the 對戰 list needs: a template is its own fragment, and inserting one inserts its children. */
  get content(): El { return this; }
  get firstElementChild(): El | null { return this.children[0] ?? null; }
  get nextElementSibling(): El | null { return this.parent?.children[this.parent.children.indexOf(this) + 1] ?? null; }
  get parentElement(): El | null { return this.parent; }
  insertBefore(el: El, ref: El | null) {
    const added = el.tag === "template" ? el.children : [el];
    added.forEach((c) => { c.remove(); });
    const at = ref ? this.children.indexOf(ref) : this.children.length;
    this.children.splice(at, 0, ...added);
    added.forEach((c) => (c.parent = this));
  }
  prepend(el: El) { this.insertBefore(el, this.children[0] ?? null); }
  replaceWith(el: El) { this.parent!.insertBefore(el, this); this.remove(); }
  scrollIntoView() { scrolledTo = this; }
  matches(sel: string): boolean {
    const tag = /^(?::scope > )?([a-z]\w*)/.exec(sel)?.[1];
    if (tag && tag !== this.tag) return false;
    return [...sel.matchAll(/\.([\w-]+)|\[([\w-]+)(?:="?([^\]"]*)"?)?\]/g)].every(([, cls, attr, value]) =>
      cls ? this.classList.contains(cls) : attr in this.attrs && (value === undefined || this.attrs[attr] === value));
  }
  all(): El[] { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelectorAll(sel: string) { return this.all().filter((e) => e.tag !== "#text" && e.matches(sel)); }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  closest(sel: string): El | null { return this.matches(sel) ? this : this.parent?.closest(sel) ?? null; }
  focus() { doc.activeElement = this; }
  getBoundingClientRect() { return { left: 100, top: 100, bottom: 140, width: 208, height: 127 }; }
  addEventListener(type: string, fn: Listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
  /** Bubble one event from this element up to the document. */
  fire(type: string, init: object = {}) {
    const e = { target: this, preventDefault: vi.fn(), stopPropagation: vi.fn(), composedPath: () => [], ...init };
    for (let el: El | null = this; el; el = el.parent) el.listeners.get(type)?.forEach((fn) => fn(e));
    doc.root.listeners.get(type)?.forEach((fn) => fn(e));
    return e;
  }
}

let scrolledTo: El | null = null;
const doc = { root: new El("#document"), body: new El("body"), activeElement: null as El | null };
const byId = new Map<string, El>();
const win = new El("window");
const copied = vi.fn(async (_text: string) => {});

const history: { records: MatchRecord[] } = { records: [] };
const handlers = new Map<string, () => void>();
/** Backend answers for the running game. */
const backend = { match: null as object | null, names: {} as object, calls: [] as string[], guideArgs: null as any, social: {} as Record<string, any>, sent: [] as [string, any][] };
const invokeMock = vi.fn(async (cmd: string, args?: any): Promise<any> => {
  backend.calls.push(cmd);
  if (cmd === "get_match_history") return structuredClone(history.records);
  if (cmd === "get_current_match") return backend.match;
  if (cmd in backend.social) {
    backend.sent.push([cmd, args]);
    const answer = backend.social[cmd];
    if (answer instanceof Error) throw answer;
    return answer;
  }
  if (cmd === "get_guide_names") { backend.guideArgs = args; return backend.names; }
  return {};
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: (cmd: string, args?: any) => invokeMock(cmd, args) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, fn: () => void) => { handlers.set(name, fn); return () => {}; }),
}));

const player = (over: Partial<PlayerStats>): PlayerStats => ({
  teamId: 100, win: true, isMe: false, name: "", championId: 1, level: 18, kills: 1, deaths: 2, assists: 3,
  damageToChampions: 100, damageTaken: 0, healing: 0, gold: 1, items: [], augments: [], spells: [], ...over,
});
const game = (gameId: number, over: Partial<MatchRecord> = {}): MatchRecord => ({
  gameId, date: "2026-12-29", time: `20:${String(gameId).padStart(2, "0")}:00`, queueId: 2400, championId: 99, puuid: "me",
  result: "win", actions: [], log: [],
  detail: {
    durationSec: 900,
    players: [
      player({ isMe: true, name: "我#TW2", championId: 99 }),
      player({ name: `隊友${gameId}#0921`, championId: 103, damageToChampions: 200 }),
      player({ teamId: 200, win: false, name: "對手#KR1", championId: 134, damageToChampions: 300 }),
    ],
  },
  ...over,
});
const pending = (gameId: number) => game(gameId, { result: "unknown", detail: undefined });

const BANNERS = ["cardSuggest", "tradeAlert", "chatSuggest"];
let ov: typeof import("./overview");
let panelMod: typeof import("./overviewPanel");
let state: (typeof import("./state"))["state"];
const openLogPage = vi.fn();
const flush = () => vi.advanceTimersByTimeAsync(0);
/** The app's one toast (toast.ts). */
const toast = () => (byId.get("toast")!.classList.contains("show") ? byId.get("toastText")!.textContent : undefined);
const panel = () => byId.get("ovPanel")!;
const menu = () => doc.body.querySelector(".ov-menu");
const rowOf = (name: string) => panel().querySelector(`[data-player="${name}"]`)!;

/** What main.ts does on a phase event. */
function phase(next: string, connected = true) {
  state.isLcuConnected = connected;
  state.lastKnownPhase = next;
  if (next === "ChampSelect") ov.renderOverviewColumns();
  else ov.resetOverviewMiniCards();
  if (connected) panelMod.noteGamePhase(next, 2400);
}
async function records(...list: MatchRecord[]) {
  history.records = list;
  handlers.get("match-history-updated")?.();
  await flush();
}

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date("2026-12-29T20:40:00") });
  vi.resetModules();
  copied.mockClear();
  Object.assign(backend, { match: null, names: {}, calls: [], guideArgs: null, social: {}, sent: [] });
  openLogPage.mockClear();
  handlers.clear();
  byId.clear();
  doc.root = new El("#document");
  doc.body = new El("body");
  doc.activeElement = null;
  win.listeners.clear();
  for (const id of ["ovSelect", "ovPanel", "miniMyChamp", "miniBench", "p-overview", "matchList", "toast", "toastText", "toastAction", ...BANNERS]) {
    const el = new El("div");
    byId.set(id, el);
    doc.body.append(el);
  }
  byId.get("p-overview")!.className = "page on";
  byId.get("toast")!.hidden = true;
  vi.stubGlobal("Element", El);
  vi.stubGlobal("HTMLDetailsElement", El);
  scrolledTo = null;
  vi.stubGlobal("window", Object.assign(win, { innerWidth: 1160, innerHeight: 700 }));
  vi.stubGlobal("navigator", { clipboard: { writeText: copied } });
  vi.stubGlobal("document", {
    body: doc.body,
    get activeElement() { return doc.activeElement; },
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new El(tag),
    addEventListener: (type: string, fn: Listener) => doc.root.addEventListener(type, fn),
    removeEventListener: (type: string, fn: Listener) =>
      doc.root.listeners.set(type, (doc.root.listeners.get(type) ?? []).filter((f) => f !== fn)),
  });
  history.records = [game(1), game(2), game(3, { result: "notPlayed", detail: undefined })];
  ov = await import("./overview");
  panelMod = await import("./overviewPanel");
  state = (await import("./state")).state;
  state.activePuuid = "me";
  const { initMatchHistory } = await import("./matchHistory");
  initMatchHistory();
  ov.initOverview({
    primarySpellKeyFromUI: () => "D",
    renderDefaultSpellPicker: () => {},
    renderSpellOverrideCount: () => {},
    saveConfigImmediate: async () => true,
    openLogPage,
    ffReminderText: () => "08:00 提醒",
  });
  await flush();
});

describe("main area per phase", () => {
  it("maps every phase to one view", () => {
    const { overviewView } = panelMod;
    expect(overviewView(false, "ChampSelect")).toBe("offline");
    expect(overviewView(false, "")).toBe("offline");
    expect(overviewView(true, "ChampSelect")).toBe("select");
    for (const p of ["GameStart", "InProgress", "Reconnect"]) expect(overviewView(true, p)).toBe("ingame");
    for (const p of ["None", "", "Lobby", "Matchmaking", "ReadyCheck", "WaitingForStats", "PreEndOfGame", "EndOfGame"])
      expect(overviewView(true, p)).toBe("match");
  });

  it("shows champ select, the running game, the latest game and the offline note in turn", () => {
    phase("ChampSelect");
    expect([byId.get("ovSelect")!.hidden, panel().hidden]).toEqual([false, true]);
    phase("InProgress");
    expect([byId.get("ovSelect")!.hidden, panel().hidden]).toEqual([true, false]);
    expect(panel().textContent).toContain("遊戲進行中");
    expect(panel().textContent).toContain("Mayhem");
    expect(panel().textContent).toContain("08:00 提醒");
    phase("ChampSelect"); // a new champ select drops the wait for the previous game
    phase("None");
    expect(panel().textContent).toContain("上一場對戰");
    expect(rowOf("隊友2#0921")).toBeTruthy(); // the newest one was dodged
    phase("", false);
    // The title row says there is no client (OFFLINE_LABEL); the page below goes straight to the local game.
    expect(panelMod.OFFLINE_LABEL).toBe("找不到 LoL 客戶端，開啟後會自動連線");
    expect(panel().textContent).not.toContain("找不到 LoL 客戶端");
    expect(panel().textContent).toContain("本機的上一場對戰");
  });

  it("still says something offline when this computer has no games", async () => {
    await records();
    phase("", false);
    expect(panel().textContent).toContain("還沒有對戰紀錄");
  });

  it("shows an empty state when only other accounts have games", async () => {
    await records(game(9, { puuid: "other" }));
    phase("Lobby");
    expect(panel().textContent).toContain("這個帳號還沒有對戰紀錄");
  });

  it("clears the three banners on leaving champ select, and late events cannot bring them back", () => {
    const session = {
      localPlayerCellId: 0,
      myTeam: [{ cellId: 0, championId: 99 }, { cellId: 1, championId: 103 }],
      benchChampions: [],
      trades: [{ id: 7, cellId: 1, state: "RECEIVED" }],
    };
    const suggest = () => {
      ov.applyAssistPayload({ kind: "card", champ_id: 103, action_id: 1, reason: "" } as any);
      ov.applyAssistPayload({ kind: "chat", chat_id: "c", text: "謝啦" } as any);
      ov.renderOverviewColumns();
    };
    phase("ChampSelect");
    ov.handleChampSelectLiveUI(session);
    suggest();
    for (const id of BANNERS) expect(byId.get(id)!.children.length, id).toBeGreaterThan(0);
    phase("GameStart");
    ov.handleChampSelectLiveUI(session);
    suggest();
    for (const id of BANNERS) {
      expect(byId.get(id)!.hidden, id).toBe(true);
      expect(byId.get(id)!.children, id).toEqual([]);
    }
    expect(ov.lastChampSelectData).toBeNull();
  });
});

describe("the running game", () => {
  /** A champion whose reference has 1048, the Mayhem 寶石手套. */
  const [key, ME] = Object.entries(guide.champions).find(([, c]) => c.augments.prismatic.some(([id]) => id === 1048))!;
  const championId = Number(key);
  const augmentIds = Object.values(ME.augments).flatMap((rows) => rows.map(([id]) => Number(id)));
  const names = () => ({
    augments: Object.fromEntries(augmentIds.map((id) => [id, id === 1048 ? "寶石手套" : `海克斯${id}號`])),
    items: Object.fromEntries(ME.coreItems.map((id) => [id, `裝備${id}號`])),
  });
  const start = async (match: object | null, p = "InProgress") => {
    backend.match = match;
    phase("ChampSelect");
    phase(p);
    await flush();
  };
  const poll = async (ms = 5_000) => {
    vi.advanceTimersByTime(ms);
    phase("InProgress");
    await flush();
  };

  beforeEach(() => records(game(1, { championId }), game(2, { championId, result: "loss" })));

  it("shows my champion with rank and local record, and the three groups in recommendation order", async () => {
    backend.names = names();
    const mine = state.profileList.find((c) => c.id === championId)!;
    mine.t = "本命";
    await start({ championId, queueId: 2400, gameId: 7 });
    const live = panel().querySelector(".ov-live")!.textContent;
    for (const text of ["遊戲進行中", mine.n, "本命", "Mayhem", "08:00 提醒", "2 場 · 勝率 50%"]) expect(live).toContain(text);
    expect(backend.guideArgs).toEqual({ augmentIds, itemIds: ME.coreItems });

    const card = panel().querySelector(".ov-guide")!;
    expect(card.textContent).toContain(`Patch ${guide.patch}`);
    for (const [rarity, label] of [["prismatic", "稜鏡"], ["gold", "金色"], ["silver", "銀色"]] as const) {
      const group = card.querySelector(`.r-${rarity}`)!;
      expect(group.textContent).toContain(label);
      const rows = ME.augments[rarity] as number[][];
      expect(group.querySelectorAll(".nm").map((e) => e.textContent)).toEqual(rows.map(([id]) => (names().augments as any)[id]));
      expect(group.querySelectorAll(".pick").map((e) => e.textContent)).toEqual(rows.map(([, pick]) => `${(pick * 100).toFixed(1)}%`));
      expect(group.querySelectorAll(".aug").map((e) => e.attrs.src)).toEqual(rows.map(([id]) => `http://icon.localhost/augment/${id}.png`));
    }
    expect(card.textContent).toContain("寶石手套");
    expect(card.querySelector(".ov-core")!.querySelectorAll(".nm").map((e) => e.textContent)).toEqual(ME.coreItems.map((id) => `裝備${id}號`));
    expect(card.textContent).not.toMatch(/勝率|win ?rate/i);
  });

  it("never rounds a rare pick down to zero", async () => {
    const { pickText } = await import("./mayhemGuide");
    expect([0, 0.0003, 0.0005, 0.1276].map(pickText)).toEqual(["0.0%", "<0.1%", "0.1%", "12.8%"]);
  });

  it("opens the data source through the backend", async () => {
    backend.names = names();
    await start({ championId, queueId: 2400, gameId: 7 });
    const link = panel().querySelector("[data-guide-source]")!;
    expect(link.textContent).toBe("Data: AramMeta");
    link.fire("click");
    expect(backend.calls).toContain("open_guide_source");
  });

  it("leaves out names the client does not know, asks again, and stops once complete", async () => {
    const all = names();
    const [first] = augmentIds;
    const { [first]: _, ...rest } = all.augments as Record<string, string>;
    backend.names = { ...all, augments: rest };
    await start({ championId, queueId: 2400, gameId: 7 });
    expect(panel().querySelectorAll(".aug")).toHaveLength(augmentIds.length - 1);
    expect(panel().textContent).not.toContain(String(first));
    backend.names = all;
    await poll();
    expect(panel().querySelectorAll(".aug")).toHaveLength(augmentIds.length);
    const asked = backend.calls.length;
    await poll();
    await poll();
    expect(backend.calls.length).toBe(asked);
  });

  it("does not apply Mayhem data to ARAM or the other Mayhem queues", async () => {
    for (const [queueId, mode] of [[450, "ARAM"], [2410, "Mayhem"]] as const) {
      await start({ championId, queueId, gameId: 7 });
      expect(panel().querySelector(".ov-live")!.textContent).toContain(mode);
      expect(panel().textContent).toContain("海克斯與核心出裝參考目前僅涵蓋 ARAM Mayhem");
      expect(panel().textContent).toContain("2 場 · 勝率 50%");
      expect(panel().querySelectorAll(".aug")).toEqual([]);
    }
    expect(backend.calls).not.toContain("get_guide_names");
  });

  it("falls back to a plain card for an unknown champion and fills in once it is known", async () => {
    await start({ championId: 0, queueId: 2400, gameId: 7 });
    expect(panel().textContent).toContain("遊戲進行中");
    expect(panel().querySelector(".ov-guide")).toBeNull();
    backend.match = { championId, queueId: 2400, gameId: 7 };
    backend.names = names();
    await poll();
    expect(panel().textContent).toContain("寶石手套");
  });

  it("drops a late answer about the previous game and goes back to waiting for its record", async () => {
    let answer!: (m: object) => void;
    phase("ChampSelect");
    invokeMock.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    phase("InProgress");
    phase("EndOfGame");
    expect(panel().textContent).toContain("正在整理上一場詳細數據");
    answer({ championId, queueId: 2400, gameId: 7 });
    await flush();
    expect(panel().querySelector(".ov-guide")).toBeNull();
    await start({ championId: 0, queueId: 2400, gameId: 8 });
    expect(panel().querySelector(".avatar")).toBeNull();
  });
});

describe("the bundled reference", () => {
  it("covers every champion with three distinct Mayhem augments per rarity and no win rates", () => {
    expect(guide).toMatchObject({ schemaVersion: 1, mode: "queue:2400", source: { attribution: "Data: AramMeta" } });
    const champions = Object.values(guide.champions);
    expect(champions).toHaveLength(173);
    for (const c of champions) {
      for (const rows of [c.augments.prismatic, c.augments.gold, c.augments.silver]) {
        expect(new Set(rows.map(([id]) => id)).size).toBe(3);
        // Arena's 寶石手套 and the Pentakill event augments.
        expect(rows.some(([id]) => [48, 3170, 3171, 3172, 3173, 3176].includes(id))).toBe(false);
      }
      expect(new Set(c.coreItems).size).toBe(2);
    }
    expect(JSON.stringify(guide)).not.toMatch(/"(wr|rawWr|winRate|score|lift)"/i);
  });
});

describe("the game that just ended", () => {
  it("never shows the previous game while the new one has no record or no detail", async () => {
    phase("InProgress");
    for (const p of ["WaitingForStats", "PreEndOfGame", "EndOfGame", "Lobby"]) {
      phase(p);
      expect(panel().textContent, p).toContain("正在整理上一場詳細數據");
      expect(rowOf("隊友2#0921"), p).toBeNull();
    }
    await records(game(1), game(2), pending(5));
    expect(panel().textContent).toContain("正在整理上一場詳細數據");
    expect(panel().textContent).toContain("12/29 20:05");
    expect(rowOf("隊友2#0921")).toBeNull();
    await records(game(1), game(2), game(5));
    expect(panel().textContent).not.toContain("正在整理");
    expect(rowOf("隊友5#0921").dataset).toMatchObject({ gameId: "5", me: "0", championId: "103" });
  });

  it("falls back to the newest record when the finished game was never recorded", () => {
    phase("InProgress");
    phase("Lobby");
    vi.advanceTimersByTime(16_000);
    panelMod.renderOverviewPanel();
    expect(rowOf("隊友2#0921")).toBeTruthy();
  });

  it("stops promising detail for an old game the client no longer has", async () => {
    await records(pending(5));
    phase("Lobby");
    expect(panel().textContent).toContain("正在整理");
    vi.setSystemTime(new Date("2026-12-29T23:00:00"));
    panelMod.renderOverviewPanel();
    expect(panel().textContent).toContain("這場沒有詳細數據");
  });
});

it("recounts the latest game when another account logs in", async () => {
  const { refreshChampionStats } = await import("./matchHistory");
  await records(game(1, { puuid: "alt" }), game(2));
  phase("Lobby");
  expect(rowOf("隊友2#0921")).toBeTruthy();
  state.activePuuid = "alt";
  refreshChampionStats(); // what main.ts calls on `account-changed`
  expect(rowOf("隊友2#0921")).toBeNull();
  expect(rowOf("隊友1#0921")).toBeTruthy();
});

describe("records that change while nothing shows them", () => {
  const reads = () => backend.calls.filter((c) => c === "get_match_history").length;
  const show = (on: boolean) => byId.get("p-overview")!.classList.toggle("on", on);

  it("are read on the way back to the overview, not before", async () => {
    phase("Lobby");
    const before = reads();
    show(false);
    await records(game(1), game(8));
    expect(reads()).toBe(before);
    const nav = new El("button");
    nav.attrs["data-go"] = "overview";
    show(true);
    nav.fire("click");
    await flush();
    expect(reads()).toBe(before + 1);
    expect(rowOf("隊友8#0921")).toBeTruthy();
    nav.fire("click"); // nothing new: no second read
    await flush();
    expect(reads()).toBe(before + 1);
  });

  it("are read once a new game runs, so the unseen game cannot pass for it", async () => {
    show(false);
    await records(game(1), game(2), game(8));
    phase("InProgress");
    await flush();
    phase("InProgress"); // the next poll
    show(true);
    phase("EndOfGame");
    expect(panel().textContent).toContain("正在整理上一場詳細數據");
    await records(game(1), game(2), game(8), game(9));
    expect(rowOf("隊友9#0921")).toBeTruthy();
  });
});

it("keeps the 雙方 choice when newer data redraws the tables", async () => {
  phase("Lobby");
  panel().querySelector('[data-teams="both"]')!.fire("click");
  expect(panel().querySelector(".ov-teams")!.classList.contains("both")).toBe(true);
  await records(game(1), game(6));
  expect(panel().querySelector(".ov-teams")!.classList.contains("both")).toBe(true);
});

describe("the latest game in one row", () => {
  const row = () => panel().querySelector(".ov-sum")!;
  beforeEach(() => phase("Lobby"));

  it("says who I played, how it went, and when", () => {
    expect(row().querySelector(".res")!.textContent).toBe("勝");
    expect(row().querySelector(".kda")!.textContent).toBe("1 / 2 / 3傷害佔 33%");
    expect(row().querySelector(".meta")!.textContent).toBe("Mayhem · 12/29 20:02 · 15:00");
    expect(panel().querySelector(".me-card")).toBeNull();
  });

  it("adds the highlight only when one holds", async () => {
    const ahead = game(4);
    const highlight = row().querySelector(".hl")!;
    expect(highlight.textContent).toContain("全隊");
    expect(highlight.getAttribute("title")).toBe(highlight.textContent);
    expect(highlight.parent).toBe(row().querySelector(".kda")!.parent); // right under the KDA
    const mate = ahead.detail!.players[1];
    Object.assign(mate, { damageTaken: 9, healing: 9, assists: 9, damageToChampions: 250 });
    await records(ahead);
    expect(row().querySelector(".hl")).toBeNull();
  });

  it("shows both teams and the time, without a row of mine, when I am not in the game", async () => {
    const other = game(5);
    other.detail!.players[0].isMe = false;
    await records(other);
    expect(row()).toBeNull();
    expect(panel().querySelector(".ov-head")!.textContent).toContain("12/29 20:05");
    expect(panel().querySelector(".no-me")).toBeTruthy();
  });
});

describe("games on the 紀錄 page", () => {
  const cards = () => byId.get("matchList")!.querySelectorAll(".match");
  const opened = () => cards().filter((c) => c.open);
  const nav = (page: string) => { const b = new El("button"); b.attrs["data-go"] = page; b.fire("click"); };
  beforeEach(() => phase("Lobby"));

  it("are all folded on arrival, after a refresh, and on every later visit", async () => {
    nav("log");
    await flush();
    expect(cards()).toHaveLength(3);
    expect(opened()).toEqual([]);
    cards()[1].querySelector(".mrow")!.fire("click");
    expect(opened()).toEqual([cards()[1]]);
    expect(cards()[1].querySelector(".me-card")).toBeTruthy();
    await records(...history.records, game(9)); // a newer game lands folded and leaves the open one alone
    expect(opened()).toEqual([cards()[2]]);
    nav("overview");
    nav("log");
    expect(opened()).toEqual([]);
  });

  it.each([
    ["the link", () => panel().querySelector("[data-view-match]")!.fire("click")],
    ["the player menu", () => {
      rowOf("隊友2#0921").fire("contextmenu", { button: 2, clientX: 300, clientY: 300 });
      menu()!.querySelector('[data-menu="view"]')!.fire("click");
    }],
  ])("open the game asked for from the overview by %s", async (_, go) => {
    openLogPage.mockImplementationOnce(() => nav("log"));
    go();
    await flush();
    expect(opened()).toHaveLength(1);
    expect(opened()[0].textContent).toContain("隊友2");
    expect(scrolledTo).toBe(opened()[0]);
  });

  it("open a game from beyond the first page too", async () => {
    await records(...Array.from({ length: 30 }, (_, i) => game(i + 1, i ? { result: "notPlayed", detail: undefined } : {})));
    openLogPage.mockImplementationOnce(() => nav("log"));
    panel().querySelector("[data-view-match]")!.fire("click");
    await flush();
    expect(cards()).toHaveLength(30);
    expect(opened()).toEqual([cards()[29]]);
  });
});

describe("player menu", () => {
  const rightClick = (name = "隊友2#0921", at = { clientX: 300, clientY: 300 }) => rowOf(name).fire("contextmenu", { button: 2, ...at });
  beforeEach(() => phase("Lobby"));

  it("opens on body with the player on top, inside the viewport, and without focusing an item", () => {
    const e = rightClick("隊友2#0921", { clientX: 1159, clientY: 699 });
    expect(e.preventDefault).toHaveBeenCalled();
    expect(menu()!.parent).toBe(doc.body);
    expect(menu()!.querySelector(".ov-menu-hd")!.textContent).toContain("隊友2#0921");
    expect(menu()!.style).toMatchObject({ left: "944px", top: "565px" });
    expect(doc.activeElement).toBe(menu());
    menu()!.fire("keydown", { key: "ArrowDown" });
    expect(doc.activeElement!.dataset.menu).toBe("copy");
  });

  it("clamps to the top left too", () => {
    return import("./playerMenu").then(({ clampToViewport }) => {
      expect(clampToViewport(-20, 3, 200, 100, 1160, 700)).toEqual({ x: 8, y: 8 });
      expect(clampToViewport(50, 60, 200, 100, 1160, 700)).toEqual({ x: 50, y: 60 });
      expect(clampToViewport(50, 60, 200, 100, 150, 80)).toEqual({ x: 8, y: 8 });
    });
  });

  it("focuses the first item when opened by keyboard, and Escape returns to the row", () => {
    const row = rowOf("隊友2#0921");
    row.fire("keydown", { key: "Enter" });
    expect(doc.activeElement!.dataset.menu).toBe("copy");
    menu()!.fire("keydown", { key: "Escape" });
    expect(menu()).toBeNull();
    expect(doc.activeElement).toBe(row);
  });

  it("copies 名字#tag and says so", async () => {
    rightClick();
    menu()!.querySelector('[data-menu="copy"]')!.fire("click");
    await flush();
    expect(copied).toHaveBeenCalledWith("隊友2#0921");
    expect(menu()).toBeNull();
    expect(toast()).toBe("已複製 隊友2#0921");
  });

  it("reports a refused clipboard instead of claiming success", async () => {
    copied.mockRejectedValueOnce(new Error("denied"));
    rightClick("我#TW2");
    menu()!.querySelector('[data-menu="copy"]')!.fire("click");
    await flush();
    expect(toast()).toContain("複製失敗");
  });

  it("opens the log page for this game", () => {
    rightClick();
    menu()!.querySelector('[data-menu="view"]')!.fire("click");
    expect(openLogPage).toHaveBeenCalledOnce();
  });

  it("closes on an outside press or a scroll, not on a press inside", () => {
    rightClick();
    menu()!.children[0].fire("pointerdown");
    expect(menu()).not.toBeNull();
    panel().fire("pointerdown");
    expect(menu()).toBeNull();
    rightClick();
    doc.root.fire("scroll");
    expect(menu()).toBeNull();
  });

  it("survives polls and redraws of the panel, and closes when the view changes", async () => {
    rightClick();
    const writes = panel().writes;
    panelMod.noteGamePhase("Lobby", 2400);
    expect(panel().writes).toBe(writes); // the poll does not touch unchanged markup
    await records(game(1), game(7));
    expect(panel().writes).toBeGreaterThan(writes);
    expect(menu()!.textContent).toContain("隊友2#0921");
    phase("ChampSelect");
    expect(menu()).toBeNull();
  });
});

describe("actions on another player", () => {
  const ids = { puuid: "p-ally", summonerId: 1234567890, gameName: "隊友", tagLine: "0921" };
  const withIds = (gameId: number, over: Partial<PlayerStats> = ids) =>
    game(gameId, {
      detail: { durationSec: 900, players: [player({ isMe: true, name: "我#TW2", puuid: "p-me" }), player({ name: "隊友#0921", championId: 103, ...over })] },
    });
  const answer = (over: object = {}) => ({ ok: true, status: 200, code: "", message: "好了", alreadyDone: false, ...over });
  const refusal = answer({ ok: false, status: 404, code: "RPC_ERROR", message: "token is empty" });
  const open = (name = "隊友#0921") => rowOf(name).fire("contextmenu", { button: 2, clientX: 10, clientY: 10 });
  const item = (action: string) => menu()!.querySelector(`[data-menu="${action}"]`)!;
  const reasons = () => Object.fromEntries(["friend", "invite", "block", "report"].map((a) => [a, item(a).children[1]?.textContent ?? ""]));
  const choose = async (action: string) => { open(); item(action).fire("click"); await flush(); };
  const dialog = () => doc.body.querySelector(".ov-dialog");
  const part = (name: string) => dialog()!.querySelector(`[data-${name}]`)! as El;
  const tick = (i: number, on = true) => { const box = dialog()!.querySelectorAll("[data-category]")[i]; box.checked = on; box.fire("change"); };

  beforeEach(async () => {
    await records(withIds(20));
    phase("Lobby");
  });

  it("offers me only copy and view, and everyone else the four actions", () => {
    open("我#TW2");
    expect(menu()!.querySelectorAll("[data-menu]").map((e) => e.dataset.menu)).toEqual(["copy", "view"]);
    open();
    expect(menu()!.querySelectorAll("[data-menu]").map((e) => e.dataset.menu)).toEqual(["copy", "view", "friend", "invite", "block", "report"]);
    expect(reasons()).toEqual({ friend: "", invite: "", block: "", report: "" });
  });

  it("allows invitations only from a party, and nothing without the client", async () => {
    for (const [p, why] of [["Matchmaking", ""], ["None", "需在組隊房內"], ["EndOfGame", "需在組隊房內"]]) {
      phase(p);
      await records(withIds(20));
      open();
      expect(reasons().invite, p).toBe(why);
    }
    backend.social = { invite_to_lobby: answer() };
    item("invite").fire("click");
    await flush();
    expect(menu()).not.toBeNull(); // a disabled item does nothing
    phase("", false);
    open();
    expect(new Set(Object.values(reasons()))).toEqual(new Set(["客戶端未連線"]));
    expect(backend.sent).toEqual([]);
  });

  it("keeps what an old record without ids can still do", async () => {
    await records(withIds(20, {}));
    open();
    expect(reasons()).toEqual({ friend: "", invite: "舊紀錄缺少識別碼", block: "舊紀錄缺少識別碼", report: "舊紀錄缺少識別碼" });
    backend.social = { send_friend_request: answer() };
    item("friend").fire("click");
    await flush();
    expect(backend.sent).toEqual([["send_friend_request", { player: { puuid: "", summonerId: 0, gameName: "隊友", tagLine: "0921" } }]]);
    await records(withIds(20, { name: "舊名字" }));
    open("舊名字");
    expect(reasons().friend).toBe("舊紀錄缺少識別碼");
  });

  it("stops offering reports after five days", () => {
    vi.setSystemTime(new Date("2027-01-03T20:19:00"));
    open();
    expect(reasons().report).toBe("");
    vi.setSystemTime(new Date("2027-01-03T20:21:00"));
    open();
    expect(reasons().report).toBe("超過 5 天");
  });

  it("sends a friend request or invitation once per click and shows the answer", async () => {
    backend.social = { send_friend_request: answer({ message: "你們已經是好友", alreadyDone: true }), invite_to_lobby: refusal };
    await choose("friend");
    expect(toast()).toBe("你們已經是好友");
    await choose("invite");
    expect(toast()).toBe("token is empty（HTTP 404 · RPC_ERROR）");
    expect(backend.sent).toEqual([["send_friend_request", { player: ids }], ["invite_to_lobby", { player: ids }]]);
  });

  it("ignores a second action while the first is still running", async () => {
    let done!: (r: object) => void;
    backend.social = { send_friend_request: new Promise((r) => (done = r)) };
    await choose("friend");
    await choose("friend");
    expect(backend.sent).toHaveLength(1);
    expect(toast()).toContain("還在處理");
    done(answer());
    await flush();
    expect(toast()).toBe("好了");
  });

  it("blocks only after a second confirmation", async () => {
    backend.social = { block_player: refusal };
    await choose("block");
    expect(dialog()!.textContent).toContain("從好友名單移除");
    expect(doc.activeElement).toBe(part("close"));
    doc.root.fire("keydown", { key: "Escape" });
    expect(dialog()).toBeNull();
    expect(doc.activeElement).toBe(rowOf("隊友#0921"));
    expect(backend.sent).toEqual([]);

    await choose("block");
    part("submit").fire("click");
    part("submit").fire("click");
    await flush();
    expect(backend.sent).toEqual([["block_player", { player: ids }]]);
    expect(part("status").textContent).toContain("HTTP 404 · RPC_ERROR");
    backend.social = { block_player: answer({ message: "已封鎖這位玩家" }) };
    part("submit").fire("click");
    await flush();
    expect(dialog()).toBeNull();
    expect(toast()).toBe("已封鎖這位玩家");
  });

  it("takes one to three of the eight reasons and sends exactly those", async () => {
    backend.social = { get_reported_players: ["p-other"], report_match_player: answer({ message: "已送出檢舉" }) };
    await choose("report");
    const boxes = dialog()!.querySelectorAll("[data-category]");
    expect(boxes.map((b) => b.dataset.category)).toEqual([
      "LEAVING_AFK", "ASSISTING_ENEMY_TEAM", "THIRD_PARTY_TOOLS", "RANK_MANIPULATION", "BOTTING", "VERBAL_ABUSE", "COMMS_ABUSE_VOICE", "INAPPROPRIATE_NAME",
    ]);
    expect(part("submit").disabled).toBe(true);
    [0, 1, 5].forEach((i) => tick(i));
    expect(boxes.map((b) => b.disabled)).toEqual([false, false, true, true, true, false, true, true]);
    expect(part("count").textContent).toBe("已選 3 / 3");
    tick(1, false);
    expect(boxes.some((b) => b.disabled)).toBe(false);
    part("comment").value = "中離";
    await records(withIds(20), withIds(21)); // a redraw behind the form leaves it alone
    expect(part("comment").value).toBe("中離");
    part("submit").fire("click");
    part("submit").fire("click");
    await flush();
    expect(backend.sent).toEqual([
      ["get_reported_players", { gameId: 20 }],
      ["report_match_player", { gameId: 20, offenderPuuid: "p-ally", categories: ["LEAVING_AFK", "VERBAL_ABUSE"], comment: "中離" }],
    ]);
    expect(dialog()).toBeNull();
    expect(toast()).toBe("已送出檢舉");
  });

  it("locks the form for a player already reported in this game", async () => {
    backend.social = { get_reported_players: ["p-ally"] };
    await choose("report");
    expect(part("status").textContent).toBe("本場已檢舉過此玩家");
    expect(part("form").disabled).toBe(true);
    tick(0);
    expect(part("submit").disabled).toBe(true);
    part("submit").fire("click");
    await flush();
    expect(backend.sent).toHaveLength(1);
  });

  it("keeps the form and shows the client's reason when a report fails", async () => {
    backend.social = { get_reported_players: [], report_match_player: refusal };
    await choose("report");
    tick(4);
    part("submit").fire("click");
    await flush();
    expect(part("status").textContent).toBe("token is empty（HTTP 404 · RPC_ERROR）");
    expect([part("form").disabled, part("submit").disabled]).toEqual([false, false]);
    expect(backend.sent).toHaveLength(2); // no retry by itself
  });
});

describe("bench columns", () => {
  it("splits from six champions, left column first", () => {
    expect([0, 1, 5, 6, 7, 8, 10].map(ov.benchColumnRows)).toEqual([0, 0, 0, 3, 4, 4, 5]);
  });

  it("keeps each champion's tier and score next to the gap", () => {
    phase("ChampSelect");
    const c = state.profileList.find((x) => x.id === 103)!;
    c.t = "本命";
    ov.handleChampSelectLiveUI({ localPlayerCellId: 0, myTeam: [{ cellId: 0, championId: 99 }], benchChampions: [{ championId: 103 }], trades: [] });
    const row = byId.get("miniBench")!.querySelector(".brow")!;
    expect(row.querySelector(".tierline")!.attrs.title).toBe("本命");
    expect(row.querySelector(".tdot")!.classList.contains("t1")).toBe(true);
    expect(Number(row.querySelector(".sc")!.textContent)).toBeGreaterThan(0);
  });

  it("keeps the ranking order in the markup and passes the row count to the grid", () => {
    phase("ChampSelect");
    const bench = (n: number) => {
      const benchChampions = state.profileList.slice(0, n * 5).filter((_, i) => i % 5 === 0).map((c) => ({ championId: c.id })).reverse();
      ov.handleChampSelectLiveUI({ localPlayerCellId: 0, myTeam: [{ cellId: 0, championId: 99 }], benchChampions, trades: [] });
      return byId.get("miniBench")!;
    };
    state.profileList.forEach((c, i) => { c.t = "愛角"; c.f = ""; c.n = `英雄${i}`; });
    const ten = bench(10);
    expect(ten.querySelector(".bench-list")!.attrs).toMatchObject({ class: "bench-list two", style: "--rows:5" });
    const deltas = ten.querySelectorAll(".delta").map((e) => Number(e.textContent));
    expect(deltas).toHaveLength(10);
    expect(new Set(deltas).size).toBeGreaterThan(1);
    expect(deltas).toEqual([...deltas].sort((a, b) => b - a));
    expect(bench(5).querySelector(".bench-list")!.attrs).toEqual({ class: "bench-list" });
  });
});
