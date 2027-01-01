import { escapeHtml, img } from "./html";
import { sendDirect, unavailableReason, type PlayerIds, type SocialAction } from "./playerActions";
import { openBlockDialog, openReportDialog } from "./playerDialogs";
import { showToast } from "./toast";

/* Right-click menu of one player row. It lives on `body`, so an overview redraw never closes or replaces it. */

/** The player a row describes, read from its `data-*` attributes. */
export interface PlayerTarget extends PlayerIds {
  /** `gameName#tagLine`; empty when the client did not report it. */
  name: string;
  championId: number;
  champion: string;
  isMe: boolean;
  gameId: number;
  /** When the game started (champ select), in ms. */
  startedAt: number;
}

export interface ClientState {
  connected: boolean;
  phase: string;
}

export interface PlayerMenuActions {
  viewMatch: (gameId: number) => void;
  client: () => ClientState;
}

const SOCIAL_ITEMS: [SocialAction, string][] = [
  ["friend", "加好友"],
  ["invite", "邀請進組隊房"],
  ["block", "封鎖玩家…"],
  ["report", "檢舉玩家…"],
];

const EDGE = 8;

/** Attributes that make a player row a menu target. */
export function playerRowAttrs(t: PlayerTarget): string {
  return ` data-player="${escapeHtml(t.name)}" data-champion-id="${t.championId}" data-champion="${escapeHtml(
    t.champion,
  )}" data-me="${t.isMe ? 1 : 0}" data-game-id="${t.gameId}" data-started-at="${t.startedAt}" data-puuid="${escapeHtml(t.puuid)}" data-summoner-id="${
    t.summonerId
  }" data-game-name="${escapeHtml(t.gameName)}" data-tag-line="${escapeHtml(t.tagLine)}" tabindex="0" role="group" aria-label="${escapeHtml(
    t.name || t.champion,
  )}" aria-haspopup="menu"`;
}

export function playerFromRow(row: HTMLElement): PlayerTarget {
  const d = row.dataset;
  const name = d.player ?? "";
  // Older records only have the joined name; a tag line never contains "#".
  const at = name.lastIndexOf("#");
  const [gameName, tagLine] = d.gameName && d.tagLine ? [d.gameName, d.tagLine] : at > 0 ? [name.slice(0, at), name.slice(at + 1)] : ["", ""];
  return {
    name,
    championId: Number(d.championId) || 0,
    champion: d.champion ?? "",
    isMe: d.me === "1",
    gameId: Number(d.gameId) || 0,
    startedAt: Number(d.startedAt) || 0,
    puuid: d.puuid ?? "",
    summonerId: Number(d.summonerId) || 0,
    gameName,
    tagLine,
  };
}

/** Keep a `w` x `h` box opened at the pointer inside the viewport. */
export function clampToViewport(x: number, y: number, w: number, h: number, vw: number, vh: number) {
  const fit = (at: number, size: number, room: number) => Math.max(EDGE, Math.min(at, room - size - EDGE));
  return { x: fit(x, w, vw), y: fit(y, h, vh) };
}

export function playerMenuHtml(t: PlayerTarget, client: ClientState): string {
  const context = [t.name ? t.champion : "", t.isMe ? "自己" : ""].filter(Boolean).join(" · ");
  // A player the client reported without a name has nothing to copy, so the item is left out.
  const copy = t.name ? `<button type="button" role="menuitem" tabindex="-1" data-menu="copy">複製 名字#tag</button>` : "";
  return `<div class="ov-menu-hd">${img(t.championId, t.champion)}<span><b>${escapeHtml(t.name || t.champion)}</b>${
    context ? `<small>${escapeHtml(context)}</small>` : ""
  }</span></div>${copy}<button type="button" role="menuitem" tabindex="-1" data-menu="view">在紀錄頁查看這場</button>${t.isMe ? "" : socialHtml(t, client)}`;
}

/** Unusable items stay focusable and say why, so the keyboard and a screen reader find the reason too. */
function socialHtml(t: PlayerTarget, client: ClientState): string {
  const items = SOCIAL_ITEMS.map(([action, label]) => {
    const why = unavailableReason(action, t, t, client);
    return `<button type="button" role="menuitem" tabindex="-1" data-menu="${action}"${why ? ` aria-disabled="true"` : ""}><span>${label}</span>${
      why ? `<small>${why}</small>` : ""
    }</button>`;
  });
  return `<div class="ov-menu-sep" role="separator"></div>${items.join("")}`;
}

async function copyName(name: string) {
  try {
    await navigator.clipboard.writeText(name);
    showToast(`已複製 ${name}`);
  } catch {
    showToast("複製失敗，請再試一次");
  }
}

/* ---------- menu ---------- */

let menuEl: HTMLElement | null = null;
let opener: HTMLElement | null = null;

export function closePlayerMenu(restoreFocus = false) {
  if (!menuEl) return;
  menuEl.remove();
  menuEl = null;
  if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true });
  opener = null;
}

function moveFocus(step: 1 | -1 | "first" | "last") {
  const items = [...(menuEl?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
  if (!items.length) return;
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next =
    step === "first" ? 0 : step === "last" ? items.length - 1 : at < 0 ? (step === 1 ? 0 : items.length - 1) : (at + step + items.length) % items.length;
  items[next].focus({ preventScroll: true });
}

/** Opened by the pointer, no item is focused until an arrow key is used; opened by keyboard, the first one is. */
export function openPlayerMenu(row: HTMLElement, at: { x: number; y: number }, byKeyboard: boolean, actions: PlayerMenuActions) {
  closePlayerMenu();
  const target = playerFromRow(row);
  const el = document.createElement("div");
  el.className = "ov-float ov-menu";
  el.tabIndex = -1;
  el.setAttribute("role", "menu");
  el.setAttribute("aria-label", target.name || target.champion);
  el.innerHTML = playerMenuHtml(target, actions.client());
  document.body.appendChild(el);
  menuEl = el;
  opener = row;
  const box = el.getBoundingClientRect();
  const pos = clampToViewport(at.x, at.y, box.width, box.height, window.innerWidth, window.innerHeight);
  el.style.left = `${pos.x}px`;
  el.style.top = `${pos.y}px`;

  el.addEventListener("click", (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>("[data-menu]");
    if (!item || item.getAttribute("aria-disabled") === "true") return;
    const action = item.dataset.menu;
    closePlayerMenu(action !== "view");
    if (action === "copy") void copyName(target.name);
    else if (action === "view") actions.viewMatch(target.gameId);
    else if (action === "block") openBlockDialog(target);
    else if (action === "report") void openReportDialog(target);
    else if (action === "friend" || action === "invite") {
      const { puuid, summonerId, gameName, tagLine } = target;
      void sendDirect(action, { puuid, summonerId, gameName, tagLine });
    }
  });
  el.addEventListener("contextmenu", (e) => e.preventDefault());
  if (byKeyboard) moveFocus("first");
  else el.focus({ preventScroll: true });
}

/** Bind the menu to every player row inside `root`; `root` itself must outlive the redraws. */
export function initPlayerMenu(root: HTMLElement, actions: PlayerMenuActions) {
  const rowOf = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>("[data-player]");
  const openAtRow = (row: HTMLElement) => {
    const r = row.getBoundingClientRect();
    openPlayerMenu(row, { x: r.left + 40, y: r.bottom }, true, actions);
  };
  root.addEventListener("contextmenu", (e) => {
    const row = rowOf(e);
    if (!row) return;
    e.preventDefault();
    // The Menu key and Shift+F10 also arrive here, but not with the right button.
    if (e.button === 2) openPlayerMenu(row, { x: e.clientX, y: e.clientY }, false, actions);
    else openAtRow(row);
  });
  root.addEventListener("keydown", (e) => {
    const row = rowOf(e);
    if (!row || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    openAtRow(row);
  });

  document.addEventListener("pointerdown", (e) => {
    if (menuEl && !menuEl.contains(e.target as Node)) closePlayerMenu();
  });
  document.addEventListener("scroll", () => closePlayerMenu(), true);
  window.addEventListener("resize", () => closePlayerMenu());
  window.addEventListener("blur", () => closePlayerMenu());
  document.addEventListener("keydown", (e) => {
    if (!menuEl) return;
    if (e.key === "Escape") closePlayerMenu(true);
    else if (e.key === "Tab") closePlayerMenu(true);
    else if (e.key === "ArrowDown") moveFocus(1);
    else if (e.key === "ArrowUp") moveFocus(-1);
    else if (e.key === "Home") moveFocus("first");
    else if (e.key === "End") moveFocus("last");
    else return;
    e.preventDefault();
  });
}
