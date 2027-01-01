import { invoke } from "@tauri-apps/api/core";
import { showToast } from "./toast";

/* What the overview's player menu can ask the LoL client to do. Each call answers one click and is
   sent once; the checks and the requests themselves are in src-tauri/src/social.rs. */

/** How a player can be named to the client; details saved before version 3 may lack the ids. */
export interface PlayerIds {
  puuid: string;
  summonerId: number;
  gameName: string;
  tagLine: string;
}

export interface SocialResult {
  ok: boolean;
  /** HTTP status of the client's answer; 0 when there was none. */
  status: number;
  code: string;
  message: string;
  alreadyDone: boolean;
}

export type SocialAction = "friend" | "invite" | "block" | "report";

/** The client only takes reports for this long after a game (Riot support, 2026-06). */
const REPORT_WINDOW_MS = 5 * 24 * 60 * 60_000;
const LOBBY_PHASES = ["Lobby", "Matchmaking"];

/** Why an action cannot be used right now, or "" when it can. */
export function unavailableReason(
  action: SocialAction,
  ids: PlayerIds,
  game: { gameId: number; startedAt: number },
  client: { connected: boolean; phase: string },
): string {
  if (!client.connected) return "客戶端未連線";
  const known = {
    friend: !!ids.puuid || (!!ids.gameName && !!ids.tagLine),
    invite: !!ids.puuid || ids.summonerId > 0,
    block: !!ids.puuid || ids.summonerId > 0,
    report: !!ids.puuid && game.gameId > 0,
  }[action];
  if (!known) return "舊紀錄缺少識別碼";
  if (action === "invite" && !LOBBY_PHASES.includes(client.phase)) return "需在組隊房內";
  if (action === "report" && Date.now() - game.startedAt > REPORT_WINDOW_MS) return "超過 5 天";
  return "";
}

/** One line for the player: the client's own words plus its status and code when it refused. */
export function resultText(r: SocialResult): string {
  return r.ok || !r.status ? r.message : `${r.message}（HTTP ${r.status} · ${r.code}）`;
}

let busy = false;

/** Run one command; null when another one is still running. A thrown error reads as a failed result. */
export async function runSocial(command: string, args: Record<string, unknown>): Promise<SocialResult | null> {
  if (busy) return null;
  busy = true;
  try {
    return await invoke<SocialResult>(command, args);
  } catch (e) {
    return { ok: false, status: 0, code: "", message: `操作失敗：${String(e)}`, alreadyDone: false };
  } finally {
    busy = false;
  }
}

export const BUSY_TEXT = "上一個操作還在處理，請稍等";
/** A failure has more to read than "done". */
export const toastResult = (r: SocialResult) => showToast(resultText(r), null, r.ok ? 3000 : 8000);

/** 加好友 and 邀請進組隊房: no dialog, the answer comes as a toast. */
export async function sendDirect(action: "friend" | "invite", player: PlayerIds) {
  const [command, pending] = action === "friend" ? ["send_friend_request", "正在送出好友邀請…"] : ["invite_to_lobby", "正在邀請…"];
  if (busy) return showToast(BUSY_TEXT);
  showToast(pending, null, 20_000);
  const result = await runSocial(command, { player });
  if (result) toastResult(result);
}
