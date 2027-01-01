import { invoke } from "@tauri-apps/api/core";
import guideData from "./data/mayhem-guide.json";
import { augmentIconUrl, escapeHtml, itemIconUrl } from "./html";

/* Augment and core-item reference for ARAM: Mayhem. The bundled file (scripts/update-mayhem-guide.mjs)
   holds ids and pick rates only; names come from the client's own tables, so they are always its zh_TW ones. */

/** The one queue the data was collected from. */
export const GUIDE_QUEUE_ID = 2400;

type Rarity = "prismatic" | "gold" | "silver";
/** `[augment id, pick rate 0..1]`, best recommendation first. */
type AugmentPick = [id: number, pick: number];
interface ChampionGuide {
  augments: Record<Rarity, AugmentPick[]>;
  coreItems: number[];
}
export interface GuideNames {
  augments: Record<string, string>;
  items: Record<string, string>;
}

const RARITY_LABELS: [Rarity, string][] = [
  ["prismatic", "稜鏡"],
  ["gold", "金色"],
  ["silver", "銀色"],
];
const guide = guideData as unknown as {
  patch: string;
  source: { url: string; attribution: string };
  champions: Record<string, ChampionGuide>;
};

export const championGuide = (championId: number): ChampionGuide | undefined => guide.champions[championId];

/** Names of everything one champion's reference shows; ids the client does not know are simply absent. */
export async function loadGuideNames(championId: number): Promise<GuideNames> {
  const entry = championGuide(championId);
  if (!entry) return { augments: {}, items: {} };
  const augmentIds = RARITY_LABELS.flatMap(([rarity]) => entry.augments[rarity].map(([id]) => id));
  return invoke<GuideNames>("get_guide_names", { augmentIds, itemIds: entry.coreItems });
}

export function hasAllNames(championId: number, names: GuideNames): boolean {
  const entry = championGuide(championId);
  return (
    !entry ||
    (RARITY_LABELS.every(([rarity]) => entry.augments[rarity].every(([id]) => names.augments[id])) &&
      entry.coreItems.every((id) => names.items[id]))
  );
}

/** A rare pick must not read as "never picked". */
export const pickText = (pick: number) => (pick > 0 && pick < 0.0005 ? "<0.1%" : `${(pick * 100).toFixed(1)}%`);

const iconHtml = (cls: string, url: string, name: string) =>
  `<img class="${cls}" src="${escapeHtml(url)}" data-n="${escapeHtml(name)}" alt="">`;

/** The right-hand card. `names` is null while they are being read. */
export function guideCardHtml(championId: number, names: GuideNames | null): string {
  const entry = championGuide(championId);
  const card = (body: string, sub = "") => `<div class="card ov-guide"><h3>海克斯與出裝參考${sub}</h3>${body}</div>`;
  if (!entry) return card(`<div class="ov-note">參考資料還沒有這個英雄。</div>`);
  const patch = `<span class="sub">Patch ${escapeHtml(guide.patch)}</span>`;
  const source = `<button type="button" class="ov-source" role="link" data-guide-source title="${escapeHtml(guide.source.url)}">${escapeHtml(guide.source.attribution)}</button>`;
  if (!names) return card(`<div class="ov-note">正在讀取名稱…</div><div class="ov-guide-ft">${source}</div>`, patch);

  // An id without a zh_TW name is left out: a bare number or another language would only confuse.
  const groups = RARITY_LABELS.map(([rarity, label]) => {
    const rows = entry.augments[rarity]
      .filter(([id]) => names.augments[id])
      .map(([id, pick]) => {
        const name = names.augments[id];
        return `<li>${iconHtml("aug", augmentIconUrl(id), name)}<span class="nm">${escapeHtml(name)}</span><span class="pick">${escapeHtml(pickText(pick))}</span></li>`;
      })
      .join("");
    return rows ? `<section class="r-${rarity}"><h4>${label}</h4><ol>${rows}</ol></section>` : "";
  }).join("");
  const items = entry.coreItems
    .filter((id) => names.items[id])
    .map((id) => `<li>${iconHtml("item", itemIconUrl(id), names.items[id])}<span class="nm">${escapeHtml(names.items[id])}</span></li>`)
    .join("");
  if (!groups && !items) {
    return card(`<div class="ov-note">讀不到海克斯和裝備的名稱，連上客戶端後會自動補上。</div><div class="ov-guide-ft">${source}</div>`, patch);
  }
  return card(
    `${groups ? `<div class="ov-augs">${groups}</div>` : ""}${items ? `<section class="ov-core"><h4>核心裝備</h4><ul>${items}</ul></section>` : ""}<div class="ov-guide-ft"><span>由上到下為推薦順序，百分比是選取率。</span>${source}</div>`,
    patch,
  );
}

export function guideUnavailableHtml(): string {
  return `<div class="card ov-guide"><h3>海克斯與出裝參考</h3><div class="ov-note">海克斯與核心出裝參考目前僅涵蓋 ARAM Mayhem。</div></div>`;
}
