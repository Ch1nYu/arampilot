/* Pure text helpers for the settings page's 連線狀態 and 資料與備份 cards. */

/** "3 分 12 秒" / "2 小時 5 分" / "4 秒" for a duration in ms. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} 小時 ${m} 分`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}

/** Local `MM/DD HH:MM:SS` for an epoch-ms timestamp. */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** `20261201-093000` → `2026/12/01 09:30`; anything else unchanged. */
export function formatBackupStamp(stamp: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(stamp);
  return m ? `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}` : stamp;
}

const REASON_LABELS: Record<string, string> = {
  import: "匯入設定前",
  "mastery-seed": "專精初排前",
  "reset-tiers": "重置排序前",
  "pk-apply": "套用二選一前",
  "before-restore": "還原備份前",
  "pre-merge": "合併帳號設定前",
  "discard-ranking": "捨棄未儲存排序前",
  daily: "每日自動備份",
  manual: "手動備份",
};

/** Human label for a backup reason from its file name. */
export function backupReasonLabel(reason: string): string {
  return REASON_LABELS[reason] ?? (reason || "手動");
}

/** Chinese label for a gameflow phase in the health card. */
export function phaseText(phase: string | null | undefined): string {
  const labels: Record<string, string> = {
    None: "首頁",
    Lobby: "大廳",
    Matchmaking: "配對中",
    ReadyCheck: "等待接受",
    ChampSelect: "選角中",
    GameStart: "載入中",
    InProgress: "遊戲中",
    Reconnect: "重新連線",
    WaitingForStats: "等待結算",
    PreEndOfGame: "結算前",
    EndOfGame: "結算",
  };
  if (!phase) return "—";
  return labels[phase] ?? phase;
}
