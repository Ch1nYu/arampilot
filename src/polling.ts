// How often the overview's connection/phase check runs. Connection changes are pushed by the
// backend (`lcu-status`), so the timer only keeps the lobby's queue label and phase current,
// which nobody sees off the overview or while the window is minimized.

export const POLL_OVERVIEW_MS = 2500;
export const POLL_BACKGROUND_MS = 8000;

export function pollIntervalMs(overviewShown: boolean, windowHidden: boolean): number {
  return overviewShown && !windowHidden ? POLL_OVERVIEW_MS : POLL_BACKGROUND_MS;
}
