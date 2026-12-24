// One popup menu shared by every dropdown and right-click list in the app.
// Only one menu is open at a time; opening another closes the first.

import { escapeHtml } from "./html";

export interface MenuItem {
  label: string;
  /** `true` / `false` renders a check column (menuitemcheckbox); undefined is a plain item. */
  checked?: boolean;
  /** SVG symbol id shown before the label. */
  icon?: string;
  /** Tier colour dot before the label (`t1` … `t5`, "" for the outline dot). */
  dot?: string;
  /** Dim text at the right edge (a shortcut or a count). */
  end?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Keep the menu open after choosing (checkable lists). */
  keepOpen?: boolean;
  /** Extra class on the row, for callers that style a row themselves. */
  className?: string;
  /** Row-end `⋯` button that swaps this menu for the returned entries. */
  more?: () => MenuEntry[];
  /** Render an inline text box instead of the label; Enter commits, Escape cancels. */
  edit?: { value: string; maxLength?: number; commit: (value: string) => void; cancel: () => void };
  /** Double-click on the row (e.g. start renaming). */
  onDoubleClick?: () => void;
  onSelect?: () => void;
}

export type MenuEntry = MenuItem | { separator: true } | { heading: string };

export interface MenuAnchor {
  x: number;
  y: number;
  /** Bottom edge of the anchor; the menu flips above `y` when it would not fit below. */
  bottom?: number;
  /** Align the menu's right edge to `x` instead of its left edge. */
  alignEnd?: boolean;
}

interface OpenMenu {
  el: HTMLElement;
  entries: MenuEntry[];
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
  /** The button that opened it; pressing it again closes the menu instead of reopening. */
  opener: HTMLElement | null;
  onClose?: () => void;
}

let current: OpenMenu | null = null;
let globalListeners = false;
/** The key that chose a row, until it is pressed again: while held it repeats on the opener. */
let chosenWith: string | null = null;

/** Pure placement: keep the menu inside the viewport with an 8px margin. */
export function menuPosition(
  anchor: MenuAnchor,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const m = 8;
  let left = anchor.alignEnd ? anchor.x - size.width : anchor.x;
  left = Math.max(m, Math.min(left, viewport.width - size.width - m));
  const below = anchor.bottom ?? anchor.y;
  let top = below;
  if (below + size.height > viewport.height - m) {
    const above = anchor.y - size.height;
    top = above >= m ? above : viewport.height - size.height - m;
  }
  return { left, top: Math.max(m, top) };
}

/** Next enabled index for arrow-key movement, wrapping at both ends; -1 when none. */
export function nextEnabled(disabled: boolean[], from: number, dir: 1 | -1): number {
  const n = disabled.length;
  for (let step = 1; step <= n; step++) {
    const i = (((from + dir * step) % n) + n) % n;
    if (!disabled[i]) return i;
  }
  return -1;
}

const isItem = (e: MenuEntry): e is MenuItem => "label" in e;

function itemHtml(item: MenuItem, index: number): string {
  if (item.edit) {
    const max = item.edit.maxLength ? ` maxlength="${item.edit.maxLength}"` : "";
    return `<div class="mi editing${item.className ? ` ${item.className}` : ""}" data-i="${index}">`
      + (item.checked !== undefined ? `<span class="ck">${item.checked ? `<svg><use href="#i-check"/></svg>` : ""}</span>` : "")
      + `<input value="${escapeHtml(item.edit.value)}"${max} aria-label="名稱"></div>`;
  }
  const role = item.checked !== undefined ? "menuitemcheckbox" : "menuitem";
  const cls = ["mi", item.danger && "danger", item.className].filter(Boolean).join(" ");
  return `<div class="${cls}" role="${role}" tabindex="-1" data-i="${index}"`
    + (item.checked !== undefined ? ` aria-checked="${item.checked}"` : "")
    + (item.disabled ? ` aria-disabled="true"` : "")
    + `>`
    + (item.checked !== undefined ? `<span class="ck">${item.checked ? `<svg><use href="#i-check"/></svg>` : ""}</span>` : "")
    + (item.icon ? `<svg><use href="#${item.icon}"/></svg>` : "")
    + (item.dot !== undefined ? `<i class="tdot${item.dot ? ` ${item.dot}` : ""}"></i>` : "")
    + `<span class="ml">${escapeHtml(item.label)}</span>`
    + (item.end ? `<span class="end">${escapeHtml(item.end)}</span>` : "")
    + (item.more ? `<button type="button" class="row-more" tabindex="-1" aria-label="${escapeHtml(item.label)} 更多"><svg><use href="#i-more"/></svg></button>` : "")
    + `</div>`;
}

function render(menu: OpenMenu) {
  menu.el.innerHTML = menu.entries
    .map((e, i) => (isItem(e) ? itemHtml(e, i) : "separator" in e ? `<div class="msep"></div>` : `<div class="mlabel">${escapeHtml(e.heading)}</div>`))
    .join("");
}

function rows(): HTMLElement[] {
  return current ? [...current.el.querySelectorAll<HTMLElement>(".mi[role]")] : [];
}

function focusRow(index: number) {
  const list = rows();
  list[index]?.focus({ preventScroll: true });
}

function place(menu: OpenMenu) {
  const r = menu.el.getBoundingClientRect();
  const { left, top } = menuPosition(menu.anchor, r, { width: window.innerWidth, height: window.innerHeight });
  menu.el.style.left = `${left}px`;
  menu.el.style.top = `${top}px`;
}

function entryFor(row: Element | null): MenuItem | null {
  if (!current || !row) return null;
  const e = current.entries[Number((row as HTMLElement).dataset.i)];
  return e && isItem(e) ? e : null;
}

function choose(item: MenuItem, restoreFocus = false) {
  if (item.disabled) return;
  if (!item.keepOpen) closeMenu(restoreFocus);
  item.onSelect?.();
}

function onMenuClick(e: MouseEvent) {
  const target = e.target as HTMLElement;
  const row = target.closest<HTMLElement>(".mi");
  const item = entryFor(row);
  if (!item || item.edit) return;
  if (target.closest(".row-more") && item.more) {
    e.stopPropagation();
    updateMenu(item.more());
    focusRow(0);
    return;
  }
  choose(item);
}

function onMenuKey(e: KeyboardEvent) {
  if (!current) return;
  const target = e.target as HTMLElement;
  if (target instanceof HTMLInputElement) {
    const item = entryFor(target.closest(".mi"));
    if (!item?.edit) return;
    if (e.key === "Enter") {
      e.preventDefault();
      item.edit.commit(target.value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      item.edit.cancel();
    }
    return;
  }
  const list = rows();
  const at = list.indexOf(document.activeElement as HTMLElement);
  const disabled = list.map((r) => r.getAttribute("aria-disabled") === "true");
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const next = nextEnabled(disabled, at < 0 ? (e.key === "ArrowDown" ? -1 : 0) : at, e.key === "ArrowDown" ? 1 : -1);
    if (next >= 0) list[next].focus({ preventScroll: true });
  } else if (e.key === "Home" || e.key === "End") {
    e.preventDefault();
    const next = e.key === "Home" ? nextEnabled(disabled, -1, 1) : nextEnabled(disabled, 0, -1);
    if (next >= 0) list[next].focus({ preventScroll: true });
  } else if (e.key === "Enter" || e.key === " ") {
    const item = entryFor(document.activeElement);
    if (item) {
      e.preventDefault();
      // Still held from opening the menu: choosing takes a new press.
      if (e.repeat) return;
      chosenWith = e.key;
      choose(item, true);
    }
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
  } else if (e.key === "Tab") {
    e.preventDefault();
    closeMenu();
  }
}

function ensureGlobalListeners() {
  if (globalListeners) return;
  globalListeners = true;
  // Any press outside, a scroll of the page, losing the window or a resize closes the menu.
  document.addEventListener("pointerdown", (e) => {
    const t = e.target as Node;
    if (current && !current.el.contains(t) && !current.opener?.contains(t)) closeMenu(false);
  }, true);
  document.querySelector(".content")?.addEventListener("scroll", () => closeMenu(false), { passive: true });
  window.addEventListener("blur", () => closeMenu(false));
  window.addEventListener("resize", () => closeMenu(false));
  // The focus is back on the opener, and a held Enter or Space would press it again.
  document.addEventListener("keydown", (e) => {
    if (e.repeat && e.key === chosenWith) {
      e.preventDefault();
      e.stopPropagation();
    } else chosenWith = null;
  }, true);
  // Escape closes the menu even when focus has left it.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && current && !e.defaultPrevented) {
      e.preventDefault();
      closeMenu();
    }
  });
}

/** Open a menu at `anchor`. Focus moves to the checked row, else the first enabled row. */
export function openMenu(
  entries: MenuEntry[],
  anchor: MenuAnchor,
  opts: { returnFocus?: HTMLElement | null; opener?: HTMLElement | null; onClose?: () => void; label?: string } = {},
) {
  closeMenu(false);
  ensureGlobalListeners();
  const el = document.createElement("div");
  el.className = "menu";
  el.setAttribute("role", "menu");
  if (opts.label) el.setAttribute("aria-label", opts.label);
  el.addEventListener("click", onMenuClick);
  el.addEventListener("dblclick", (e) => entryFor((e.target as HTMLElement).closest(".mi"))?.onDoubleClick?.());
  el.addEventListener("keydown", onMenuKey);
  el.addEventListener("contextmenu", (e) => e.preventDefault());
  current = { el, entries, anchor, returnFocus: opts.returnFocus ?? opts.opener ?? null, opener: opts.opener ?? null, onClose: opts.onClose };
  render(current);
  document.body.append(el);
  place(current);
  focusInitial();
}

function focusInitial() {
  if (!current) return;
  const input = current.el.querySelector<HTMLInputElement>(".mi.editing input");
  if (input) {
    input.focus();
    input.select();
    return;
  }
  const list = rows();
  const checked = list.findIndex((r) => r.getAttribute("aria-checked") === "true");
  const first = nextEnabled(list.map((r) => r.getAttribute("aria-disabled") === "true"), -1, 1);
  focusRow(checked >= 0 ? checked : first);
}

/** Replace the open menu's entries in place (a checked row changed, a row went into rename mode). */
export function updateMenu(entries: MenuEntry[]) {
  if (!current) return;
  const focused = rows().indexOf(document.activeElement as HTMLElement);
  const hadFocus = current.el.contains(document.activeElement);
  current.entries = entries;
  render(current);
  place(current);
  if (current.el.querySelector(".mi.editing")) focusInitial();
  else if (focused >= 0) focusRow(Math.min(focused, rows().length - 1));
  // The focused row (or rename box) was replaced: keep focus in the menu so its keys still work.
  else if (hadFocus) focusInitial();
}

/** Close the open menu; focus goes back to the opener unless the close came from a click elsewhere. */
export function closeMenu(restoreFocus = true) {
  if (!current) return;
  const { el, returnFocus, onClose } = current;
  const input = el.querySelector<HTMLInputElement>(".mi.editing input");
  const pending = input ? entryFor(input.closest(".mi")) : null;
  current = null;
  el.remove();
  // A rename left open by clicking elsewhere keeps what was typed.
  if (input && pending?.edit) pending.edit.commit(input.value);
  if (restoreFocus) returnFocus?.focus({ preventScroll: true });
  onClose?.();
}

export function isMenuOpen(): boolean {
  return current !== null;
}

/** Toggle a dropdown from its button: closes it when this button's menu is open, else opens. */
export function toggleMenu(opener: HTMLElement, entries: () => MenuEntry[], opts: { alignEnd?: boolean; label?: string } = {}) {
  if (current?.opener === opener) {
    closeMenu();
    return;
  }
  opener.setAttribute("aria-expanded", "true");
  openMenu(entries(), anchorBelow(opener, opts.alignEnd), {
    opener,
    label: opts.label,
    onClose: () => opener.setAttribute("aria-expanded", "false"),
  });
}

/** Anchor just below an element, left-aligned (or right-aligned with `alignEnd`). */
export function anchorBelow(el: HTMLElement, alignEnd = false): MenuAnchor {
  const r = el.getBoundingClientRect();
  return { x: alignEnd ? r.right : r.left, y: r.top, bottom: r.bottom + 4, alignEnd };
}
