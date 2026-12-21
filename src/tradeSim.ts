// Trade rule check under 遊戲設定 → 隊友換角 → 試算: pick the champion in
// hand and the one a teammate offers, see what the current rules would do.

import { activeSegValue, stepperValue } from "./formControls";
import { escapeHtml } from "./html";
import { state } from "./state";
import { calculateScores, UNRANKED_BASELINE_SCORE } from "./tiers";
import type { TierChampion } from "./types";

export type TradeKind = "accept" | "reject" | "skip";

export interface TradeRules {
  threshold: number;
  /** Tiers never given away, e.g. "本命愛角"; empty means no limit. */
  rejectTiers: string;
  friendPolicy: string;
  isFriend: boolean;
}

export const TRADE_KIND_LABEL: Record<TradeKind, string> = { accept: "同意", reject: "拒絕", skip: "不處理" };

/** What the trade rules decide for `mine` → `offer`, with a one-line reason. */
export function tradeVerdict(
  mine: TierChampion,
  offer: TierChampion,
  scores: Record<number, number | null | undefined>,
  rules: TradeRules,
): { kind: TradeKind; why: string } {
  const holdHigh = rules.rejectTiers.length > 0 && rules.rejectTiers.includes(mine.t);
  if (mine.id === offer.id) return { kind: "skip", why: "同一隻英雄，不用換" };
  if (rules.isFriend && rules.friendPolicy === "auto_accept") return { kind: "accept", why: "好友發起，照設定直接同意" };
  if (rules.isFriend && rules.friendPolicy === "manual") return { kind: "skip", why: "好友發起，留給你決定" };
  if (mine.f === "lock") return { kind: "reject", why: `${mine.n}標為不換出` };
  if (offer.f === "nograb") return { kind: "reject", why: `${offer.n}標為不搶` };
  if (mine.f === "give") return { kind: "accept", why: `${mine.n}標為隨時可換` };
  if (scores[offer.id] == null) {
    return holdHigh
      ? { kind: "reject", why: `手上是${mine.t}，${offer.n}未分類，自動拒絕` }
      : { kind: "skip", why: `${offer.n}未分類，留給你決定` };
  }
  if (scores[mine.id] == null && (offer.t === "封印" || offer.t === "勉強")) {
    return { kind: "skip", why: `手上的${mine.n}未分類，${offer.n}是${offer.t}，留給你決定` };
  }
  const myScore = scores[mine.id] ?? UNRANKED_BASELINE_SCORE;
  const offerScore = scores[offer.id] as number;
  const diff = offerScore - myScore;
  const math = `${offer.n} ${offerScore} − ${mine.n} ${myScore} = ${diff >= 0 ? "+" : ""}${diff}`;
  if (diff >= rules.threshold) {
    return holdHigh
      ? { kind: "skip", why: `高出 ${diff} 分達到門檻，但手上是${mine.t}，留給你決定` }
      : { kind: "accept", why: `${math}，達到 ${rules.threshold} 分` };
  }
  if (holdHigh) return { kind: "reject", why: `手上是${mine.t}，自動拒絕` };
  return { kind: "skip", why: `${math}，沒到 ${rules.threshold} 分` };
}

let simMine: HTMLSelectElement | null = null;
let simOffer: HTMLSelectElement | null = null;

/** Refill both pickers from the ranking, keeping the current picks when they still exist. */
export function fillTradeOptions() {
  if (!simMine || !simOffer) return;
  const list = state.profileList;
  const options = list.map((c) => `<option value="${c.id}">${escapeHtml(c.n)}</option>`).join("");
  const pick = (previous: string, preferredId: number, index: number) => {
    if (list.some((c) => String(c.id) === previous)) return previous;
    if (list.some((c) => c.id === preferredId)) return String(preferredId);
    return String(list[index]?.id ?? list[0]?.id ?? "");
  };
  const previousMine = simMine.value;
  const previousOffer = simOffer.value;
  simMine.innerHTML = options;
  simOffer.innerHTML = options;
  simMine.value = pick(previousMine, 81, 0); // Ezreal
  simOffer.value = pick(previousOffer, 267, 1); // Nami
}

export function renderTradeSim() {
  const v = document.getElementById("verdict");
  if (!v || !simMine?.value || !simOffer?.value) return;
  const list = state.profileList;
  const mine = list.find((c) => c.id === +simMine!.value);
  const offer = list.find((c) => c.id === +simOffer!.value);
  if (!mine || !offer) return;
  const { kind, why } = tradeVerdict(mine, offer, calculateScores(list), {
    threshold: stepperValue("thAccept", 10),
    rejectTiers: activeSegValue("rejTier"),
    friendPolicy: activeSegValue("friendTradePolicy") || "manual",
    isFriend: activeSegValue("simWho") === "friend",
  });
  v.innerHTML = `<b class="${kind}">${TRADE_KIND_LABEL[kind]}</b><span>${escapeHtml(why)}</span>`;
}

/** Register the check's listeners; the rule controls re-run it when they change. */
export function initTradeSim() {
  simMine = document.getElementById("simMine") as HTMLSelectElement | null;
  simOffer = document.getElementById("simOffer") as HTMLSelectElement | null;
  simMine?.addEventListener("change", renderTradeSim);
  simOffer?.addEventListener("change", renderTradeSim);
  // The who-is-asking toggle is a local what-if, not a setting: no save.
  document.getElementById("simWho")?.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("button");
    if (!b) return;
    document.querySelectorAll("#simWho button").forEach((x) => x.classList.toggle("on", x === b));
    renderTradeSim();
  });
  for (const id of ["thAccept", "rejTier", "friendTradePolicy"]) {
    document.getElementById(id)?.addEventListener("change", renderTradeSim);
  }
}
