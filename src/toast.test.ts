import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = () => void;

/** Just enough of an element for toast.ts. */
function fakeEl() {
  const classes = new Set<string>();
  const listeners: Record<string, Listener[]> = {};
  return {
    hidden: true,
    textContent: "",
    dataset: {} as Record<string, string>,
    offsetWidth: 0,
    classList: {
      add: (c: string) => void classes.add(c),
      remove: (c: string) => void classes.delete(c),
      toggle: (c: string, on: boolean) => void (on ? classes.add(c) : classes.delete(c)),
      contains: (c: string) => classes.has(c),
    },
    addEventListener: (type: string, fn: Listener) => void (listeners[type] ||= []).push(fn),
    fire: (type: string) => listeners[type]?.forEach((fn) => fn()),
  };
}

let els: Record<string, ReturnType<typeof fakeEl>>;
let toast: typeof import("./toast");

beforeEach(async () => {
  vi.useFakeTimers();
  els = { toast: fakeEl(), toastText: fakeEl(), toastAction: fakeEl() };
  vi.stubGlobal("document", { getElementById: (id: string) => els[id] ?? null });
  vi.resetModules();
  toast = await import("./toast");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const shown = () => !els.toast.hidden && els.toast.classList.contains("show");

describe("toast", () => {
  it("sits on the configured edge and lets a plain note go after about 1.2 s", () => {
    toast.showToast("已複製");
    expect(els.toast.dataset.edge).toBe(toast.TOAST_EDGE);
    expect(shown()).toBe(true);
    expect(els.toastAction.hidden).toBe(true);
    vi.advanceTimersByTime(toast.NOTE_MS - 1);
    expect(shown()).toBe(true);
    vi.advanceTimersByTime(1);
    // Fading: no longer shown, removed from layout once the fade is over.
    expect(els.toast.classList.contains("show")).toBe(false);
    expect(els.toast.hidden).toBe(false);
    vi.advanceTimersByTime(200);
    expect(els.toast.hidden).toBe(true);
  });

  it("keeps a note with 復原 up for 4 s, and the button runs once and closes it", () => {
    const run = vi.fn();
    toast.showToast("已把阿璃移到本命", { label: "復原", run });
    expect(els.toastAction.hidden).toBe(false);
    expect(els.toastAction.textContent).toBe("復原");
    vi.advanceTimersByTime(toast.NOTE_MS + 500);
    expect(shown()).toBe(true);
    els.toastAction.fire("click");
    expect(run).toHaveBeenCalledTimes(1);
    expect(shown()).toBe(false);

    toast.showToast("已把阿璃移到愛角", { label: "復原", run });
    vi.advanceTimersByTime(toast.ACTION_MS);
    expect(shown()).toBe(false);
  });

  it("shows one at a time: a new note replaces the old one and restarts the clock", () => {
    toast.showToast("第一則");
    vi.advanceTimersByTime(1000);
    toast.showToast("第二則");
    expect(els.toastText.textContent).toBe("第二則");
    vi.advanceTimersByTime(1000);
    expect(shown()).toBe(true);
    vi.advanceTimersByTime(toast.NOTE_MS);
    expect(shown()).toBe(false);
  });

  it("says 已儲存 with the check, but never over a note that still offers 復原", () => {
    toast.showSavedToast();
    expect(els.toastText.textContent).toBe("已儲存");
    expect(els.toast.classList.contains("saved")).toBe(true);

    toast.showToast("已把阿璃移到本命", { label: "復原", run: () => {} });
    expect(els.toast.classList.contains("saved")).toBe(false);
    toast.showSavedToast();
    expect(els.toastText.textContent).toBe("已把阿璃移到本命");
    expect(els.toastAction.hidden).toBe(false);

    vi.advanceTimersByTime(toast.ACTION_MS + 200);
    toast.showSavedToast();
    expect(els.toastText.textContent).toBe("已儲存");
    expect(shown()).toBe(true);
  });

  it("holds while the pointer is on it", () => {
    toast.showSavedToast();
    els.toast.fire("pointerenter");
    vi.advanceTimersByTime(toast.NOTE_MS * 3);
    expect(shown()).toBe(true);
    els.toast.fire("pointerleave");
    vi.advanceTimersByTime(toast.NOTE_MS);
    expect(shown()).toBe(false);
  });

  it("keeps a note up for as long as it asks, and a new note goes back to the usual time", () => {
    toast.showToast("正在邀請…", null, 20_000);
    expect(els.toast.classList.contains("long")).toBe(true);
    vi.advanceTimersByTime(19_999);
    expect(shown()).toBe(true);
    toast.showToast("已複製");
    expect(els.toast.classList.contains("long")).toBe(false);
    vi.advanceTimersByTime(toast.NOTE_MS + 1);
    expect(els.toast.classList.contains("show")).toBe(false);
  });
});
