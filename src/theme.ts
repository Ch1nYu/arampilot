// Theme (dark / light "fog" / follow Windows) and accent. Both live as attributes on <html>, so every
// color comes from the CSS tokens in styles.css; nothing here writes a color value.

export type ThemePref = "dark" | "light" | "system";
export type ThemeName = "dark" | "light";

export const ACCENTS = ["ivory", "crimson", "amber", "emerald", "violet"] as const;
export type Accent = (typeof ACCENTS)[number];

/** Names shown as the swatch tooltips; ivory turns to ink on the light theme, hence 素色. */
export const ACCENT_NAMES: Record<Accent, string> = {
  ivory: "素色",
  crimson: "緋紅",
  amber: "琥珀",
  emerald: "翡翠",
  violet: "暮紫",
};

const THEME_KEY = "app-theme";
const ACCENT_KEY = "app-accent";

export function normalizeThemePref(value: unknown): ThemePref {
  return value === "light" || value === "system" ? value : "dark";
}

export function normalizeAccent(value: unknown): Accent {
  return (ACCENTS as readonly string[]).includes(value as string) ? (value as Accent) : "ivory";
}

export function resolveTheme(pref: ThemePref, systemLight: boolean): ThemeName {
  if (pref === "system") return systemLight ? "light" : "dark";
  return pref;
}

/** The titlebar toggle flips what is on screen and pins it (leaving 跟隨系統). */
export function toggledPref(pref: ThemePref, systemLight: boolean): ThemePref {
  return resolveTheme(pref, systemLight) === "dark" ? "light" : "dark";
}

let pref: ThemePref = normalizeThemePref(readStorage(THEME_KEY));
let accent: Accent = normalizeAccent(readStorage(ACCENT_KEY));
let listeners: (() => void)[] = [];
const systemQuery = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : null;

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage disabled: the config file still carries the choice.
  }
}

/**
 * Swap the theme without animating colors: every element with a color transition would otherwise
 * repaint for its whole duration at once, the most expensive kind of transition there is.
 */
function paint() {
  const root = document.documentElement;
  const name = resolveTheme(pref, systemQuery?.matches ?? false);
  const changed = root.dataset.theme !== name || root.dataset.accent !== accent;
  if (!changed) return;
  root.classList.add("theme-switching");
  root.dataset.theme = name;
  root.dataset.accent = accent;
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("theme-switching")));
  listeners.forEach((fn) => fn());
}

export function themePref(): ThemePref {
  return pref;
}

export function currentTheme(): ThemeName {
  return resolveTheme(pref, systemQuery?.matches ?? false);
}

export function currentAccent(): Accent {
  return accent;
}

export function setThemePref(next: unknown) {
  pref = normalizeThemePref(next);
  writeStorage(THEME_KEY, pref);
  paint();
}

export function setAccent(next: unknown) {
  accent = normalizeAccent(next);
  writeStorage(ACCENT_KEY, accent);
  paint();
}

export function toggleTheme() {
  setThemePref(toggledPref(pref, systemQuery?.matches ?? false));
}

/** Runs after every repaint of theme or accent (pickers, titlebar icon). */
export function onThemeChange(fn: () => void) {
  listeners.push(fn);
}

/** First paint from the last stored choice; the config file confirms it once loaded. */
export function initTheme() {
  listeners = [];
  systemQuery?.addEventListener("change", () => {
    if (pref === "system") paint();
  });
  paint();
}
