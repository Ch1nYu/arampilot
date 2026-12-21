// One toast at the bottom of the window: what just happened, with an optional
// 復原 / 重做 button. A new toast replaces the old one.

const SHOW_MS = 5000;
let timer: ReturnType<typeof setTimeout> | undefined;
let action: (() => void) | null = null;
let wired = false;

function hide() {
  clearTimeout(timer);
  timer = undefined;
  const el = document.getElementById("toast");
  if (el) el.hidden = true;
  action = null;
}

function arm() {
  clearTimeout(timer);
  timer = setTimeout(hide, SHOW_MS);
}

function wire(el: HTMLElement) {
  if (wired) return;
  wired = true;
  document.getElementById("toastAction")?.addEventListener("click", () => {
    const run = action;
    hide();
    run?.();
  });
  // Reading or reaching for the button keeps it up.
  el.addEventListener("pointerenter", () => clearTimeout(timer));
  el.addEventListener("pointerleave", arm);
}

export function showToast(text: string, button: { label: string; run: () => void } | null = null) {
  const el = document.getElementById("toast");
  const label = document.getElementById("toastText");
  const btn = document.getElementById("toastAction");
  if (!el || !label || !btn) return;
  wire(el);
  label.textContent = text;
  btn.hidden = !button;
  btn.textContent = button?.label ?? "";
  action = button?.run ?? null;
  // Restart the entrance animation when one toast replaces another.
  el.hidden = false;
  el.classList.remove("in");
  void el.offsetWidth;
  el.classList.add("in");
  arm();
}

export function hideToast() {
  hide();
}
