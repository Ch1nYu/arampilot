import { isImeKey } from "./keyboard";
import type { ModeSettings } from "./types";
import {
  ROW_SUPPORTED,
  normalizeModeSettings,
  rowModes,
  toggleRowMode,
  toggleScopeMode,
  type ModeRow,
  type ModeScopeState,
} from "./modeSettings";

export type AutomationMode = "aram" | "mayhem";

export function modeSettingsPair(aram?: ModeSettings, mayhem?: ModeSettings): Record<AutomationMode, ModeSettings> {
  return {
    aram: normalizeModeSettings(aram ?? mayhem),
    mayhem: normalizeModeSettings(mayhem ?? aram),
  };
}

/** One switch drives both stored minimize flags; either one on shows it on. */
export function keepMinimizedFromConfig(afterAccept?: boolean, inChampSelect?: boolean): boolean {
  return Boolean(afterAccept) || Boolean(inChampSelect);
}

let scopeState: ModeScopeState = { mode_scope: ["aram", "mayhem"], feature_mode_overrides: {} };

export function modeScopeFromUI(): ModeScopeState {
  return {
    mode_scope: [...scopeState.mode_scope],
    feature_mode_overrides: Object.fromEntries(
      Object.entries(scopeState.feature_mode_overrides).map(([row, list]) => [row, [...(list ?? [])]]),
    ),
  };
}

export function applyModeScopeToUI(state: ModeScopeState) {
  scopeState = state;
  renderModeScope();
}

function paintChip(button: HTMLElement, on: boolean, disabled = false) {
  button.classList.toggle("on", on);
  button.setAttribute("aria-pressed", String(on));
  if (button instanceof HTMLButtonElement) button.disabled = disabled;
}

function renderModeScope() {
  document.querySelectorAll<HTMLElement>("#cfgModeScope button").forEach((button) => {
    paintChip(button, scopeState.mode_scope.includes(button.dataset.v ?? ""));
  });
  document.querySelectorAll<HTMLElement>("[data-scope-row]").forEach((group) => {
    const row = group.dataset.scopeRow as ModeRow;
    const supported = ROW_SUPPORTED[row] ?? [];
    const modes = rowModes(scopeState, row);
    group.querySelectorAll<HTMLElement>("button").forEach((button) => {
      const mode = button.dataset.v ?? "";
      paintChip(button, modes.includes(mode), !supported.includes(mode));
    });
  });
  document.querySelectorAll<HTMLElement>("[data-scope-toggle]").forEach((toggle) => {
    const row = toggle.dataset.scopeToggle as ModeRow;
    const dot = toggle.querySelector<HTMLElement>(".advanced-dot");
    if (dot) dot.hidden = !scopeState.feature_mode_overrides[row];
  });
}

export function syncAutomationDetails() {
  document.querySelectorAll(".auto-advanced").forEach((details) => {
    const dot = details.querySelector<HTMLElement>(".advanced-dot");
    if (!dot) return;
    dot.hidden = ![...details.querySelectorAll<HTMLElement>("[data-default-value]")].some((control) => {
      const value = control instanceof HTMLInputElement
        ? control.type === "checkbox" ? String(control.checked) : control.value
        : String(control.classList.contains("on"));
      return value !== control.dataset.defaultValue;
    });
  });
}

function initModeScope(page: HTMLElement, onChange: () => void) {
  page.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const toggle = target.closest<HTMLButtonElement>(".scope-toggle");
    if (toggle) {
      const panel = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
      const open = toggle.getAttribute("aria-expanded") !== "true";
      toggle.setAttribute("aria-expanded", String(open));
      if (panel) panel.hidden = !open;
      return;
    }
    const chip = target.closest<HTMLButtonElement>("button[data-v]");
    if (!chip || chip.disabled) return;
    const mode = chip.dataset.v ?? "";
    if (chip.closest("#cfgModeScope")) {
      scopeState = toggleScopeMode(scopeState, mode);
    } else {
      const row = chip.closest<HTMLElement>("[data-scope-row]")?.dataset.scopeRow as ModeRow | undefined;
      if (!row) return;
      scopeState = { ...scopeState, feature_mode_overrides: toggleRowMode(scopeState, row, mode) };
    }
    renderModeScope();
    onChange();
  });
  renderModeScope();
}

export function initAutomationPage(onMode: (mode: AutomationMode) => void, onChange: () => void) {
  const page = document.getElementById("p-auto");
  const nav = page?.querySelector("nav");
  const scroll = page?.closest<HTMLElement>(".content");
  if (!page || !nav || !scroll) return;
  const links = [...nav.querySelectorAll<HTMLAnchorElement>("a[href^='#']")];
  const sections = links.map((link) => document.getElementById(link.hash.slice(1)));
  let highlighted = links.findIndex((link) => link.hasAttribute("aria-current"));
  let navigation: { top: number; arrived: boolean } | undefined;
  let scrollFrame: number | undefined;
  const selectSection = (index: number) => {
    if (highlighted === index) return;
    links[highlighted]?.removeAttribute("aria-current");
    links[index]?.setAttribute("aria-current", "location");
    highlighted = index;
  };
  const highlightSection = () => {
    scrollFrame = undefined;
    if (!page.classList.contains("on")) return;
    if (navigation) {
      // A short final section can make multiple anchors share the same scroll destination.
      if (Math.abs(scroll.scrollTop - navigation.top) <= 1) {
        navigation.arrived = true;
        return;
      }
      if (!navigation.arrived) return;
      // A scrollbar drag can scroll without sending wheel or keyboard events to the page.
      navigation = undefined;
    }
    const top = nav.getBoundingClientRect().bottom + 28;
    let current = 0;
    sections.forEach((section, index) => {
      if (section && section.getBoundingClientRect().top <= top) current = index;
    });
    if (scroll.scrollTop > 0 && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1) {
      current = links.length - 1;
    }
    selectSection(current);
  };
  const scheduleHighlight = () => {
    if (scrollFrame === undefined && page.classList.contains("on")) {
      scrollFrame = requestAnimationFrame(highlightSection);
    }
  };
  const releaseSelection = () => {
    if (!navigation || !page.classList.contains("on")) return;
    navigation = undefined;
    scheduleHighlight();
  };
  scroll.addEventListener("scroll", scheduleHighlight, { passive: true });
  scroll.addEventListener("wheel", (event) => {
    if (event.deltaY !== 0 && !event.ctrlKey) releaseSelection();
  }, { passive: true });
  scroll.addEventListener("touchmove", releaseSelection, { passive: true });
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || isImeKey(event) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!(event.target instanceof Element) || event.target.closest("input, textarea, select, [contenteditable]")) return;
    if (event.key === " " && event.target.closest("button, summary")) return;
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) releaseSelection();
  });

  const jump = (target: HTMLElement, index: number, smooth: boolean) => {
    const margin = parseFloat(getComputedStyle(target).scrollMarginBlockStart) || 0;
    const offset = target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientTop;
    const top = Math.max(0, Math.min(scroll.scrollTop + offset - margin, scroll.scrollHeight - scroll.clientHeight));
    navigation = { top, arrived: Math.abs(scroll.scrollTop - top) <= 1 };
    selectSection(index);
    target.focus({ preventScroll: true });
    const animate = smooth && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    scroll.scrollTo({ top, behavior: animate ? "smooth" : "instant" });
  };
  links.forEach((link, index) => link.addEventListener("click", (event) => {
    const section = sections[index];
    if (!section) return;
    event.preventDefault();
    jump(section, index, true);
  }));

  document.getElementById("autoEditMode")?.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest("button");
    const mode = button?.dataset.v;
    if (!button || (mode !== "aram" && mode !== "mayhem")) return;
    button.parentElement?.querySelectorAll("button").forEach((choice) => {
      choice.classList.toggle("on", choice === button);
      choice.setAttribute("aria-pressed", String(choice === button));
    });
    onMode(mode);
  });
  document.getElementById("cfgKeepMinimized")?.addEventListener("change", onChange);
  initModeScope(page, onChange);
  for (const type of ["input", "change", "click"]) {
    page.addEventListener(type, syncAutomationDetails);
  }

  return (id?: string) => {
    const target = id ? document.getElementById(id) : null;
    const section = target?.closest(".auto-section");
    const index = sections.findIndex((item) => item !== null && item === section);
    if (target && index >= 0) jump(target, index, false);
    else {
      navigation = undefined;
      selectSection(0);
    }
  };
}
