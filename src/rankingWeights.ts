// Per-champion pairwise weights (`elo` / `matches`) from the removed 階層內二選一.
// No screen reads them any more, but every write path carries them through so a
// user's accumulated weights are never dropped (AGENTS.md).

export const eloMap: Record<number, number> = {};
export const pkComparisonsMap: Record<number, number> = {};

export function replaceWeights(target: Record<number, number>, source: Record<number, number>) {
  for (const key of Object.keys(target)) delete target[Number(key)];
  for (const [key, value] of Object.entries(source)) target[Number(key)] = value;
}
