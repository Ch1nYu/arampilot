// 總覽 as a list of small sections. Each section is a bare element with a fixed id that its owner
// module fills in (overview.ts, overviewPanel.ts, clientPanel.ts, main.ts, logs.ts). This file only says which
// sections exist and in which order: to rearrange the overview, edit OVERVIEW_BODY or OVERVIEW_HEAD.

export interface OverviewSection {
  /** The id the owner module looks the element up by. */
  id: string;
  tag?: "div" | "button";
  className?: string;
  /** Starts hidden: a banner that only shows with something to say. */
  hidden?: boolean;
  /** Fixed inner markup, for owners that only update parts of it. */
  html?: string;
  attrs?: Record<string, string>;
}

const STEPS: [phase: string, label: string][] = [
  ["Lobby", "大廳"],
  ["Matchmaking", "配對中"],
  ["ReadyCheck", "接受對戰"],
  ["ChampSelect", "選角"],
  ["InProgress", "遊戲中"],
];

export const OVERVIEW_SECTIONS = {
  /** Phase track; main.ts lights the steps. */
  track: {
    id: "ovTrack",
    className: "ptrack",
    html:
      `<div class="psteps">${STEPS.map(([phase]) => `<div class="pstep" id="st-${phase}"></div>`).join("")}</div>` +
      `<div class="plabels">${STEPS.map(([, label]) => `<span>${label}</span>`).join("")}</div>`,
  },
  /** Found a match: accept / decline and the countdown (clientPanel.ts). */
  readyCheck: { id: "cpReady", className: "alert cp-ready", hidden: true },
  /** Suggestion banners (overview.ts). */
  card: { id: "cardSuggest", className: "alert", hidden: true },
  trade: { id: "tradeAlert", className: "alert", hidden: true },
  chat: { id: "chatSuggest", className: "alert", hidden: true },
  /** 手上: the champion in hand, its spells and hold tag (overview.ts). */
  hand: { id: "miniMyChamp", className: "card ov-me" },
  /** 板凳, each row with its tier dot and score (overview.ts). */
  bench: { id: "miniBench", className: "card ov-bench" },
  /** Outside champ select: the latest game, the running game or the offline note (overviewPanel.ts). */
  panel: { id: "ovPanel", className: "ov-panel", hidden: true },
  /** The newest log line; the whole row opens 紀錄 → 執行紀錄 (logs.ts fills the spans). */
  lastLog: {
    id: "ovLastLog",
    tag: "button",
    className: "log-line",
    attrs: { type: "button", "data-go": "log", "data-log-view": "exec", title: "查看完整紀錄" },
    html: `<span class="t" id="logShortTime"></span><span class="x" id="logShortText"></span><span class="r" id="logShortReason"></span><svg class="go" aria-hidden="true"><use href="#i-chev"/></svg>`,
  },
  /** 打開 LoL 用戶端 (clientPanel.ts wires it wherever it is mounted). Off the overview for now: tray only. */
  openClient: {
    id: "cpOpenClient",
    tag: "button",
    className: "btn cp-open",
    attrs: { type: "button", title: "把 LoL 用戶端叫到前面；這場不再自動藏起或縮小" },
    html: "打開 LoL 用戶端",
  },
} satisfies Record<string, OverviewSection>;

export type SectionName = keyof typeof OVERVIEW_SECTIONS;
/** One section, or several side by side; `id` lets an owner show and hide the whole row. */
export type OverviewRow = SectionName | { id?: string; cols: SectionName[] };

/**
 * The overview below its header, top to bottom. The one place that decides the order.
 * overviewPanel.ts shows either the champ select row or the panel, by game phase.
 */
export const OVERVIEW_BODY: OverviewRow[] = [
  "readyCheck",
  "card",
  "trade",
  "chat",
  { id: "ovSelect", cols: ["hand", "bench"] },
  "panel",
  "lastLog",
];

/** What shares the header row with the title and the phase line. Add "openClient" to bring that button back. */
export const OVERVIEW_HEAD: SectionName[] = ["track"];

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export function sectionHtml(name: SectionName): string {
  const s: OverviewSection = OVERVIEW_SECTIONS[name];
  const tag = s.tag ?? "div";
  const attrs = Object.entries(s.attrs ?? {})
    .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
    .join("");
  const cls = s.className ? ` class="${s.className}"` : "";
  return `<${tag} id="${s.id}"${cls} data-section="${name}"${attrs}${s.hidden ? " hidden" : ""}>${s.html ?? ""}</${tag}>`;
}

export function overviewBodyHtml(rows: OverviewRow[] = OVERVIEW_BODY): string {
  return rows
    .map((row) => (typeof row === "string" ? sectionHtml(row) : `<div class="ov-cols"${row.id ? ` id="${row.id}"` : ""}>${row.cols.map(sectionHtml).join("")}</div>`))
    .join("");
}

/** Build the overview once at start-up, before any module looks its sections up. */
export function mountOverview() {
  const body = document.getElementById("ovBody");
  if (body) body.innerHTML = overviewBodyHtml();
  const head = document.querySelector("#p-overview .page-head");
  if (head && OVERVIEW_HEAD.length) head.insertAdjacentHTML("beforeend", OVERVIEW_HEAD.map(sectionHtml).join(""));
}
