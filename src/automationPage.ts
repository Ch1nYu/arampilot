import { setCheckbox } from "./formControls";
import type { ModeSettings } from "./types";
import { normalizeModeSettings } from "./modeSettings";

export type AutomationMode = "aram" | "mayhem";

export function modeSettingsPair(aram?: ModeSettings, mayhem?: ModeSettings): Record<AutomationMode, ModeSettings> {
  return {
    aram: normalizeModeSettings(aram ?? mayhem),
    mayhem: normalizeModeSettings(mayhem ?? aram),
  };
}

export function minimizeSwitchState(afterAccept: boolean, inChampSelect: boolean) {
  return { checked: afterAccept || inChampSelect, indeterminate: afterAccept !== inChampSelect };
}

export function syncAutomationDetails() {
  const combined = document.querySelector<HTMLInputElement>("#cfgKeepMinimized");
  if (combined) {
    const afterAccept = document.querySelector<HTMLInputElement>("#cfgAcceptMinimize")?.checked ?? false;
    const inChampSelect = document.querySelector<HTMLInputElement>("#cfgChampSelectMinimize")?.checked ?? false;
    Object.assign(combined, minimizeSwitchState(afterAccept, inChampSelect));
  }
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

export function jumpToAutomation(id: string, smooth = false) {
  const target = document.getElementById(id);
  if (!target) return;
  target.focus({ preventScroll: true });
  const animate = smooth && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  target.scrollIntoView({ behavior: animate ? "smooth" : "instant", block: "start" });
}

export function initAutomationPage(onMode: (mode: AutomationMode) => void, onChange: () => void) {
  const page = document.getElementById("p-auto");
  const nav = page?.querySelector("nav");
  const scroll = page?.closest(".content");
  if (!page || !nav || !scroll) return;
  const links = [...nav.querySelectorAll<HTMLAnchorElement>("a[href^='#']")];
  const sections = links.map((link) => document.getElementById(link.hash.slice(1)));
  let highlighted = links.findIndex((link) => link.hasAttribute("aria-current"));
  let scrollFrame: number | undefined;
  const highlightSection = () => {
    scrollFrame = undefined;
    if (!page.classList.contains("on")) return;
    const top = nav.getBoundingClientRect().bottom + 28;
    let current = 0;
    sections.forEach((section, index) => {
      if (section && section.getBoundingClientRect().top <= top) current = index;
    });
    if (scroll.scrollTop > 0 && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1) {
      current = links.length - 1;
    }
    if (highlighted === current) return;
    links[highlighted]?.removeAttribute("aria-current");
    links[current]?.setAttribute("aria-current", "location");
    highlighted = current;
  };
  scroll.addEventListener("scroll", () => {
    if (scrollFrame === undefined && page.classList.contains("on")) {
      scrollFrame = requestAnimationFrame(highlightSection);
    }
  }, { passive: true });
  links.forEach((link) => link.addEventListener("click", (event) => {
    event.preventDefault();
    jumpToAutomation(link.hash.slice(1), true);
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
  document.getElementById("cfgKeepMinimized")?.addEventListener("change", (event) => {
    const enabled = (event.target as HTMLInputElement).checked;
    setCheckbox("cfgAcceptMinimize", enabled);
    setCheckbox("cfgChampSelectMinimize", enabled);
    syncAutomationDetails();
    onChange();
  });
  for (const type of ["input", "change", "click"]) {
    page.addEventListener(type, (event) => {
      if ((event.target as HTMLElement).id !== "cfgKeepMinimized") syncAutomationDetails();
    });
  }
}
