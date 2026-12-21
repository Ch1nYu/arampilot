/** Icons are served from the app's own disk cache through the `icon` protocol (src-tauri/src/icon_cache.rs). */
export const ICON_ORIGIN = "http://icon.localhost";

/** Bumped when the backend re-downloads the icons, so new URLs bypass what the page already loaded. */
let iconRev = 0;
const revQuery = () => (iconRev > 0 ? `?r=${iconRev}` : "");

export const ICON = (id: number) => `${ICON_ORIGIN}/champion/${id}.png${revQuery()}`;
/** 56 px copy of a champion portrait for cells drawn at 22–34 px; decodes to a fifth of the full icon. */
export const THUMB = (id: number) => `${ICON_ORIGIN}/thumb/${id}.png${revQuery()}`;
export const spellIconUrl = (file: string) => `${ICON_ORIGIN}/spell/${file}${revQuery()}`;
export const augmentIconUrl = (id: number) => `${ICON_ORIGIN}/augment/${id}.png${revQuery()}`;
export const itemIconUrl = (id: number) => `${ICON_ORIGIN}/item/${id}.png${revQuery()}`;
/** Loading-screen art of one champion (jpeg, so its own path). */
export const loadScreenUrl = (championId: number) => `${ICON_ORIGIN}/loadscreen/${championId}.jpg${revQuery()}`;

/** Same icon URL with its revision replaced. */
export function iconUrlWithRev(url: string, rev: number): string {
  return `${url.split("?")[0]}?r=${rev}`;
}

/** Call after the backend refreshed the cache: later renders and the images already on the page reload. */
export function reloadIcons(root: ParentNode): void {
  iconRev += 1;
  root.querySelectorAll<HTMLImageElement>(`img[src^="${ICON_ORIGIN}/"]`).forEach((el) => {
    el.src = iconUrlWithRev(el.src, iconRev);
  });
}

/** Full-size portrait, for the big art (flash card, VS cards, the overview's own champion). */
export const img = (id: number, n: string) => `<img src="${ICON(id)}" data-n="${escapeHtml(n)}" alt="" decoding="async">`;
/** Small portrait, for list rows and chips. */
export const thumb = (id: number, n: string) => `<img src="${THUMB(id)}" data-n="${escapeHtml(n)}" alt="" decoding="async">`;

/** Escape every dynamic string before it is concatenated into innerHTML. */
export function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
