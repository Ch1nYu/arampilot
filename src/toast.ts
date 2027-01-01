// The app's one toast: what just happened, centred on one edge of the window.
// 已儲存 and the 復原 / 重做 notes share it; one at a time, a new one replaces the old.

/** Which edge every toast sits on; styles.css has the rules for both. The one place to change it. */
export const TOAST_EDGE: "bottom" | "top" = "bottom";
/** A plain note (已儲存) leaves after this long. */
export const NOTE_MS = 1200;
/** A note with 復原 / 重做 stays long enough to reach the button; hovering keeps it up. */
export const ACTION_MS = 4000;
/** Matches the fade-out in styles.css; the element is hidden once it has faded. */
const FADE_OUT_MS = 160;

let timer: ReturnType<typeof setTimeout> | undefined;
let fadeTimer: ReturnType<typeof setTimeout> | undefined;
let action: (() => void) | null = null;
/** How long the current note stays. */
let stay = NOTE_MS;
let wired = false;

function hide() {
  clearTimeout(timer);
  timer = undefined;
  action = null;
  const el = document.getElementById("toast");
  if (!el) return;
  el.classList.remove("show");
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(() => {
    el.hidden = true;
  }, FADE_OUT_MS);
}

function arm() {
  clearTimeout(timer);
  timer = setTimeout(hide, stay);
}

function wire(el: HTMLElement) {
  if (wired) return;
  wired = true;
  el.dataset.edge = TOAST_EDGE;
  document.getElementById("toastAction")?.addEventListener("click", () => {
    const run = action;
    hide();
    run?.();
  });
  // Reading or reaching for the button keeps it up.
  el.addEventListener("pointerenter", () => clearTimeout(timer));
  el.addEventListener("pointerleave", () => {
    if (el.classList.contains("show")) arm();
  });
}

function show(text: string, button: { label: string; run: () => void } | null, saved: boolean, ms?: number) {
  const el = document.getElementById("toast");
  const label = document.getElementById("toastText");
  const btn = document.getElementById("toastAction");
  if (!el || !label || !btn) return;
  wire(el);
  clearTimeout(fadeTimer);
  label.textContent = text;
  el.classList.toggle("saved", saved);
  // A longer note may wrap instead of being cut.
  el.classList.toggle("long", ms != null);
  btn.hidden = !button;
  btn.textContent = button?.label ?? "";
  action = button?.run ?? null;
  stay = ms ?? (action ? ACTION_MS : NOTE_MS);
  if (el.hidden) {
    // Start from the faded state so the entrance plays.
    el.hidden = false;
    void el.offsetWidth;
  }
  el.classList.add("show");
  arm();
}

/** What just happened, with an optional 復原 / 重做 button; `ms` keeps a note that takes longer to read, or is still running. */
export function showToast(text: string, button: { label: string; run: () => void } | null = null, ms?: number) {
  show(text, button, false, ms);
}

/**
 * ✓ 已儲存 after a write the player caused. It never replaces a note that still
 * offers 復原 or 重做: that note already says what changed, and the button matters more.
 */
export function showSavedToast() {
  const el = document.getElementById("toast");
  if (action && el && el.classList.contains("show")) return;
  show("已儲存", null, true);
}
