// Hero search: one query against the Chinese name and the English name. Pure, no DOM.

import { CHAMPION_NAMES_EN } from "./championNamesEn";

/** Lower-case and drop spaces and punctuation, so "kaisa", "Kai'Sa" and "kai sa" all meet. */
export function searchKey(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

/** Whether `query` hits the champion's Chinese name (`name`) or its English name; an empty query hits all. */
export function matchesChampion(query: string, id: number, name: string): boolean {
  const q = searchKey(query);
  if (!q) return true;
  return searchKey(name).includes(q) || searchKey(CHAMPION_NAMES_EN[id] ?? "").includes(q);
}
