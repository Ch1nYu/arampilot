// Generic form controls: segmented buttons, switches, sliders and their gates.
// Everything here touches the DOM, so the listeners are registered by
// initFormControls() from main.ts at the original startup point.

/* ---------- Generic Controls ---------- */

/**
 * Wires the segmented buttons, check lists and number sliders; called from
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
        const on = b.classList.toggle("on");
        b.setAttribute("aria-pressed", String(on));
        const input = b.querySelector<HTMLInputElement>(".sw input");
        if (input) input.checked = on;
        onChange();
      }
    })
  );
  initSteppers(onChange, onCommit);
}

/** A segment button's box inside its `.seg`, in whole CSS pixels from the padding edge. */
export interface SegmentBox { left: number; top: number; width: number; height: number }

/** The box the selected pill takes over, or null while the button has no layout (hidden page). */
export function segmentBox(button: HTMLElement): SegmentBox | null {
  const { offsetLeft: left, offsetTop: top, offsetWidth: width, offsetHeight: height } = button;
  return width && height ? { left, top, width, height } : null;
}

/** Sizes the pill itself instead of scaling a fixed box, so its corners and edges stay crisp. */
export function placeSegmentIndicator(indicator: HTMLElement, box: SegmentBox) {
  for (const key of ["left", "top", "width", "height"] as const) {
    const value = `${box[key]}px`;
    if (indicator.style[key] !== value) indicator.style[key] = value;
  }
}

function initSegmentIndicators() {
  if (typeof ResizeObserver === "undefined" || typeof MutationObserver === "undefined") return;
  const segments = new Map<Node, { measure: () => void; showSelection: () => void }>();
  const resize = new ResizeObserver((entries) => {
    const changed = new Set(entries.map(({ target }) => segments.get(target)));
    changed.forEach((segment) => segment?.measure());
    changed.forEach((segment) => segment?.showSelection());
  });
  const selection = new MutationObserver((records) => {
    const changed = new Set(records.map(({ target }) => segments.get(target)));
    changed.forEach((segment) => segment?.showSelection());
  });
  document.querySelectorAll<HTMLElement>(".seg").forEach((seg) => {
    const buttons = [...seg.querySelectorAll("button")];
    const indicator = document.createElement("span");
    indicator.className = "seg-indicator";
    indicator.hidden = true;
    indicator.setAttribute("aria-hidden", "true");
    seg.prepend(indicator);
    const boxes = new Map<HTMLButtonElement, SegmentBox | null>();
    const segment = {
      // ResizeObserver runs after layout. Changing selection leaves these button sizes intact.
      measure() {
        for (const button of buttons) boxes.set(button, segmentBox(button));
      },
      showSelection() {
        const button = buttons.find((choice) => choice.classList.contains("on"));
        const box = button ? boxes.get(button) : undefined;
        if (box) placeSegmentIndicator(indicator, box);
        indicator.hidden = !box;
      },
    };
    segments.set(seg, segment);
    resize.observe(seg);
    buttons.forEach((button) => {
      segments.set(button, segment);
      resize.observe(button);
      selection.observe(button, { attributes: true, attributeFilter: ["class"] });
    });
  });
}

let recentTouch = false;
let pendingTouch = false;

/** Tell a write the player caused on a settings page from a background one, so only the first says 已儲存. */
export function initSaveFeedback() {
  const rememberTouch = (event: Event) => {
    if (!(event.target instanceof HTMLElement)) return;
    const page = event.target.closest("#p-game, #p-settings");
    if (!page || event.target.closest(".af-chev, .af-adv-t, #simWho, [data-sheet], .af-sheet header, [data-go]")) return;
    recentTouch = true;
    setTimeout(() => { recentTouch = false; }, 0);
  };
  for (const event of ["input", "change", "click"]) {
    document.addEventListener(event, rememberTouch, true);
  }
}

/** A debounced save is queued: keep the touch until that save is written. */
export function queueSaveFeedback() {
  if (recentTouch) pendingTouch = true;
}

/** Whether the write starting now came from the player (and forget it). */
export function takeSaveFeedback(): boolean {
  const touched = recentTouch || pendingTouch;
  pendingTouch = false;
  return touched;
}

export function setCheckbox(id: string, on: boolean) {
  const input = document.getElementById(id) as HTMLInputElement | null;
  if (input) input.checked = on;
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

/* ---------- Number slider: [━━●━━ value unit] ---------- */

export interface StepperSpec {
  min: number;
  max: number;
  step: number;
  /** Decimals shown for plain numbers. */
  dp?: number;
  /** Value is seconds shown as MM:SS. */
  time?: boolean;
}

/** Arrow keys in the number box: `kstep` (defaults to the slider step), ten times with Shift. */
export function keyStepSpec(spec: StepperSpec, kstep: number | undefined, shift: boolean): StepperSpec {
  return { ...spec, step: (kstep ?? spec.step) * (shift ? 10 : 1) };
}

/** Slider fill as a 0–1 fraction; a legacy value outside the range pins to the nearer end. */
export function sliderFraction(value: number, spec: StepperSpec): number {
  if (!(spec.max > spec.min)) return 0;
  return Math.min(1, Math.max(0, (value - spec.min) / (spec.max - spec.min)));
}

const roundNoise = (v: number) => Math.round(v * 1e6) / 1e6;

/** `MM:SS` with the fractional seconds a legacy value may carry (mirror of `config::format_ff_time`). */
export function formatClock(seconds: number): string {
  const ms = Math.round(Math.max(0, seconds) * 1000);
  const minutes = Math.floor(ms / 60000);
  const rest = ms % 60000;
  const secs = Math.floor(rest / 1000);
  const frac = rest % 1000;
  const base = `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return frac === 0 ? base : `${base}.${String(frac).padStart(3, "0").replace(/0+$/, "")}`;
}

/** Seconds from `MM:SS` (mirror of `config::parse_ff_time`), or null when it does not parse. */
export function parseClock(raw: string): number | null {
  const parts = raw.trim().split(":");
  if (parts.length !== 2 || parts.some((p) => p.trim() === "")) return null;
  const m = Number(parts[0]);
  const s = Number(parts[1]);
  return Number.isFinite(m) && Number.isFinite(s) && m >= 0 && s >= 0 ? m * 60 + s : null;
}

/** Text shown in a stepper; the exact value stays in `data-value`. */
export function formatStepper(value: number, spec: StepperSpec): string {
  if (spec.time) return formatClock(value);
  return spec.dp ? value.toFixed(spec.dp) : String(Math.round(value));
}

/**
 * One arrow-key step. A value outside the range (a legacy setting) is kept when
 * the press would move it further out, and otherwise moves one step toward
 * the range; it never snaps to the far end.
 */
export function stepStepper(value: number, dir: 1 | -1, spec: StepperSpec): number {
  if (dir > 0 && value >= spec.max) return value;
  if (dir < 0 && value <= spec.min) return value;
  const next = roundNoise(value + dir * spec.step);
  if (dir > 0 && value < spec.max) return Math.min(next, Math.max(spec.max, value));
  return Math.max(next, Math.min(spec.min, value));
}

/** Typed entry: parsed and clamped into the range, or null to restore the old text. */
export function parseStepperInput(raw: string, spec: StepperSpec): number | null {
  const n = spec.time ? parseClock(raw) : Number(raw.trim());
  if (n === null || !Number.isFinite(n) || raw.trim() === "") return null;
  const clamped = Math.min(spec.max, Math.max(spec.min, n));
  return spec.time ? roundNoise(clamped) : spec.dp ? clamped : Math.round(clamped);
}

function stepperSpec(el: HTMLElement): StepperSpec {
  return {
    min: Number(el.dataset.min ?? 0),
    max: Number(el.dataset.max ?? 100),
    step: Number(el.dataset.step ?? 1),
    dp: el.dataset.dp ? Number(el.dataset.dp) : undefined,
    time: el.dataset.time === "1",
  };
}

function paintStepper(el: HTMLElement) {
  const spec = stepperSpec(el);
  const value = Number(el.dataset.value ?? 0);
  const num = el.querySelector<HTMLInputElement>("input.num");
  const range = el.querySelector<HTMLInputElement>("input[type=range]");
  if (num && document.activeElement !== num) num.value = formatStepper(value, spec);
  if (range) {
    range.value = String(Math.min(spec.max, Math.max(spec.min, value)));
    range.style.setProperty("--p", String(sliderFraction(value, spec)));
  }
}

function commitStepper(el: HTMLElement, value: number, onChange: () => void) {
  const changed = Number(el.dataset.value) !== value;
  el.dataset.value = String(value);
  paintStepper(el);
  if (!changed) return;
  el.dispatchEvent(new Event("change", { bubbles: true }));
  onChange();
}

function initSteppers(onChange: () => void, onCommit: () => void) {
  document.querySelectorAll<HTMLElement>(".stepper").forEach((el) => {
    const label = el.dataset.label ?? "";
    const spec = stepperSpec(el);
    el.innerHTML = `<input type="range" min="${spec.min}" max="${spec.max}" step="${spec.step}" tabindex="-1" aria-hidden="true">`
      + `<input class="num" inputmode="${spec.time ? "text" : "decimal"}" aria-label="${label}">`
      + `<span class="unit">${el.dataset.unit ?? ""}</span>`;
    const num = el.querySelector<HTMLInputElement>("input.num")!;
    const range = el.querySelector<HTMLInputElement>("input[type=range]")!;
    paintStepper(el);
    // Dragging saves through the debounce; letting go writes at once.
    range.addEventListener("input", (e) => {
      e.stopPropagation();
      commitStepper(el, Number(range.value), onChange);
    });
    range.addEventListener("change", (e) => {
      e.stopPropagation();
      onCommit();
    });
    num.addEventListener("keydown", (e) => {
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const kstep = el.dataset.kstep ? Number(el.dataset.kstep) : undefined;
        const next = stepStepper(Number(el.dataset.value ?? 0), e.key === "ArrowUp" ? 1 : -1, keyStepSpec(spec, kstep, e.shiftKey));
        num.value = formatStepper(next, spec);
        commitStepper(el, next, onChange);
      } else if (e.key === "Enter") {
        num.blur();
      }
    });
    num.addEventListener("change", (e) => {
      e.stopPropagation();
      const parsed = parseStepperInput(num.value, spec);
      if (parsed === null) {
        num.value = formatStepper(Number(el.dataset.value ?? 0), spec);
        return;
      }
      num.value = formatStepper(parsed, spec);
      commitStepper(el, parsed, onChange);
    });
    num.addEventListener("blur", () => { num.value = formatStepper(Number(el.dataset.value ?? 0), spec); });
  });
}

export function setStepperValue(id: string, value: number) {
  const el = document.getElementById(id);
  if (!el || !Number.isFinite(value)) return;
  el.dataset.value = String(value);
  paintStepper(el);
}

export function stepperValue(id: string, fallback: number): number {
  const v = Number(document.getElementById(id)?.dataset.value);
  return Number.isFinite(v) ? v : fallback;
}
