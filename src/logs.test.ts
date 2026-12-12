import { expect, it, vi } from "vitest";
import type { LogRow } from "./logs";

it("shows disk history and concurrent live rows once, newest first", async () => {
  const panel = { innerHTML: "" };
  vi.stubGlobal("document", { getElementById: (id: string) => id === "logFull" ? panel : null });
  const row = (seq: number, title: string) => ({ seq, title, time: "12:00:00", kind: "sys" as const, reason: "" });
  let deliver: (event: { payload: LogRow & { seq: number } }) => void;
  vi.doMock("@tauri-apps/api/event", () => ({
    listen: async (_name: string, callback: typeof deliver) => { deliver = callback; },
  }));
  vi.doMock("@tauri-apps/api/core", () => ({
    invoke: async () => {
      deliver({ payload: row(3, "newest") });
      deliver({ payload: row(1, "snapshot") });
      return [1, [row(1, "snapshot")]];
    },
  }));
  try {
    const { initLogHistory } = await import("./logs");
    await initLogHistory();
    deliver!({ payload: row(2, "middle") });
    deliver!({ payload: row(1, "snapshot") });
    expect(panel.innerHTML.match(/newest|middle|snapshot/g)).toEqual(["newest", "middle", "snapshot"]);
  } finally {
    vi.unstubAllGlobals();
    vi.doUnmock("@tauri-apps/api/event");
    vi.doUnmock("@tauri-apps/api/core");
  }
});
