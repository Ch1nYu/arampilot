// Generic form controls: segmented buttons, switches, sliders and their gates.
// Everything here touches the DOM, so the listeners are registered by
// initFormControls() from main.ts at the original startup point.

/* ---------- Generic Controls ---------- */
const rangeUpdaters = new Map<string, () => void>();
const gateUpdaters = new Map<string, () => void>();

// Sliders may use fractional steps (0.1); trim float noise and trailing zeros.
export function formatRangeLabel(input: HTMLInputElement): string {
  const raw = Number(input.value);
  const shown = Number.isFinite(raw) ? String(Math.round(raw * 10) / 10) : input.value;
  if (input.dataset.zero && Number(shown) === 0) return input.dataset.zero;
  return (input.dataset.prefix || "") + shown + (input.dataset.suffix || "");
}

/**
 * Wires the segmented buttons, switches, sliders and gates; called from
 * main.ts at the original startup point.
 *
 * `onChange` is debounced by the caller while a slider is being dragged;
 * `onCommit` runs when the slider is released so the final value is written
 * immediately instead of waiting out the debounce.
 */
export function initFormControls(onChange: () => void, onCommit: () => void = onChange) {
  initSegmentIndicators();
  document.querySelectorAll("[data-seg]").forEach((seg) =>
    seg.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest("button");
      if (!b) return;
      seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      seg.dispatchEvent(new Event("change"));
      onChange();
    })
  );
  document.querySelectorAll("[data-chk]").forEach((c) =>
    c.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest("button");
      if (b) {
        b.classList.toggle("on");
        onChange();
      }
    })
  );
  document.querySelectorAll("input[type=range]").forEach((r) => {
    const input = r as HTMLInputElement;
    const numBuddy =
      input.nextElementSibling instanceof HTMLInputElement && input.nextElementSibling.type === "number"
        ? (input.nextElementSibling as HTMLInputElement)
        : null;
    const out = input.parentElement?.querySelector(".val") as HTMLElement | null;
    const paint = () => {
      const min = Number(input.min || 0);
      const max = Number(input.max || 100);
      const frac = max > min ? (Number(input.value) - min) / (max - min) : 0;
      // Unitless fraction; CSS aligns the fill edge to the thumb center.
      input.style.setProperty("--p", String(frac));
    };
    const upd = () => {
      paint();
      if (numBuddy && numBuddy.value !== input.value) {
        numBuddy.value = input.value;
      }
      if (!out) return;
      out.textContent = formatRangeLabel(input);
    };
    input.addEventListener("input", () => {
      upd();
      onChange();
    });
    input.addEventListener("change", () => {
      upd();
      onCommit();
    });
    if (numBuddy) {
      numBuddy.addEventListener("input", () => {
        const min = Number(input.min || 0);
        const max = Number(input.max || 40);
        const raw = Number(numBuddy.value);
        if (Number.isFinite(raw)) {
          const clamped = Math.max(min, Math.min(max, Math.round(raw)));
          input.value = String(clamped);
          if (out) out.textContent = formatRangeLabel(input);
          input.dispatchEvent(new Event("change"));
          onChange();
        }
      });
      numBuddy.addEventListener("change", () => {
        numBuddy.value = input.value;
      });
    }
    upd();
    if (input.id) rangeUpdaters.set(input.id, upd);
  });
  document.querySelectorAll("[data-gate]").forEach((sw) => {
    const input = sw as HTMLInputElement;
    const targetId = input.dataset.gate;
    const targetEl = targetId ? document.getElementById(targetId) : null;
    const upd = () => targetEl?.classList.toggle("dim-off", !input.checked);
    input.addEventListener("change", () => {
      upd();
      onChange();
    });
    upd();
    if (input.id) gateUpdaters.set(input.id, upd);
  });
}

function initSegmentIndicators() {
  if (typeof ResizeObserver === "undefined" || typeof MutationObserver === "undefined") return;
  const updates = new Map<HTMLElement, () => void>();
  const resize = new ResizeObserver((entries) => {
    entries.forEach(({ target }) => updates.get(target as HTMLElement)?.());
  });
  const selection = new MutationObserver((records) => {
    const segments = new Set(records.map(({ target }) => (target as HTMLElement).closest<HTMLElement>(".seg")));
    segments.forEach(seg => { if (seg) updates.get(seg)?.(); });
  });
  document.querySelectorAll<HTMLElement>(".seg").forEach((seg) => {
    const indicator = document.createElement("span");
    indicator.className = "seg-indicator";
    indicator.setAttribute("aria-hidden", "true");
    seg.prepend(indicator);
    const update = () => {
      const button = seg.querySelector<HTMLButtonElement>("button.on");
      indicator.hidden = !button || button.offsetWidth === 0;
      if (indicator.hidden || !button) return;
      indicator.style.setProperty("--seg-x", `${button.offsetLeft}px`);
      indicator.style.setProperty("--seg-y", `${button.offsetTop}px`);
      indicator.style.width = `${button.offsetWidth}px`;
      indicator.style.height = `${button.offsetHeight}px`;
    };
    updates.set(seg, update);
    resize.observe(seg);
    seg.querySelectorAll("button").forEach((button) => {
      updates.set(button, update);
      resize.observe(button);
    });
    selection.observe(seg, { subtree: true, attributes: true, attributeFilter: ["class"] });
    update();
  });
}

let recentHeading: HTMLElement | null = null;
let pendingHeading: HTMLElement | null = null;
let savedTimer: ReturnType<typeof setTimeout> | undefined;
let savedNotice: HTMLElement | undefined;

/** Match a successful write to the title beside the control that triggered it. */
export function initSaveFeedback() {
  const rememberHeading = (event: Event) => {
    if (!(event.target instanceof HTMLElement)) return;
    const page = event.target.closest("#p-auto, #p-settings");
    if (!page || event.target.closest("#autoEditMode, .auto-nav, [data-go]")) return;
    recentHeading = event.target.closest(".auto-feature, .auto-section, .card")?.querySelector("h2, h3")
      ?? page.querySelector("h1");
    setTimeout(() => { recentHeading = null; }, 0);
  };
  for (const event of ["input", "change", "click"]) {
    document.addEventListener(event, rememberHeading, true);
  }
}

export function queueSaveFeedback() {
  if (recentHeading) pendingHeading = recentHeading;
}

export function takeSaveFeedback(): HTMLElement | null {
  const heading = recentHeading ?? pendingHeading;
  pendingHeading = null;
  return heading;
}

export function showSaved(heading: HTMLElement) {
  clearTimeout(savedTimer);
  savedNotice?.remove();
  const notice = document.createElement("span");
  notice.className = "setting-saved";
  notice.setAttribute("role", "status");
  heading.append(notice);
  notice.textContent = "✓ 已儲存";
  savedNotice = notice;
  savedTimer = setTimeout(() => notice.remove(), 1200);
}

export function setCheckbox(id: string, on: boolean) {
  const input = document.getElementById(id) as HTMLInputElement | null;
  if (!input) return;
  input.checked = on;
  gateUpdaters.get(id)?.();
}

export function setRangeValue(id: string, value: number) {
  const input = document.getElementById(id) as HTMLInputElement | null;
  if (!input) return;
  input.value = String(value);
  rangeUpdaters.get(id)?.();
}

export function setTextInput(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement | null;
  if (input) input.value = value;
}

export function setSegValue(id: string, value: string) {
  document.querySelectorAll<HTMLElement>(`#${id} button`).forEach((b) => {
    b.classList.toggle("on", (b.dataset.v || "") === value);
  });
}

export function activeSegValue(id: string): string {
  const el = document.querySelector(`#${id} .on`) as HTMLElement | null;
  return el?.dataset.v || "";
}

export function setChkValues(id: string, values: string[]) {
  document.querySelectorAll<HTMLElement>(`#${id} button`).forEach((b) => {
    b.classList.toggle("on", values.includes(b.dataset.v || ""));
  });
}

export function activeChkValues(id: string): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`#${id} button.on`)).map((b) => b.dataset.v || "");
}

export function checkboxValue(id: string, fallback: boolean): boolean {
  const el = document.getElementById(id) as HTMLInputElement | null;
  return el ? el.checked : fallback;
}

export function numberValue(id: string, fallback: number): number {
  const el = document.getElementById(id) as HTMLInputElement | null;
  const v = el ? Number(el.value) : NaN;
  return Number.isFinite(v) ? v : fallback;
}

export function textValue(id: string, fallback: string): string {
  const el = document.getElementById(id) as HTMLInputElement | null;
  const v = el?.value.trim() || "";
  return v || fallback;
}
