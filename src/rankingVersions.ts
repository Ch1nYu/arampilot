// Text for the 版本紀錄 sheet. Pure: no DOM, no Tauri.

/** A row from `list_ranking_versions`. */
export interface RankingVersionMeta {
  id: string;
  stamp: string;
  reason: string;
  note: string;
  /** Champions placed in a tier (not 未分類). */
  champions: number;
}

/** Why a version was taken, as shown under its time. */
export function versionReasonLabel(reason: string, note = ""): string {
  switch (reason) {
    case "open":
      return "開啟 App";
    case "switch":
      return note ? `切換到「${note}」之前` : "切換存檔之前";
    case "restore":
      return "還原版本之前";
    case "mastery-seed":
      return "專精初排之前";
    case "reset":
      return "全部重置之前";
    case "migrate":
      return "改版前最後一次手動儲存";
    default:
      return reason || "自動";
  }
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** `YYYYMMDD-HHMMSS` → 今天 14:03 / 昨天 22:10 / 12/18 23:02 / 2025/12/18 23:02. */
export function versionWhen(stamp: string, now = new Date()): string {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})\d{2}$/.exec(stamp);
  if (!m) return stamp;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const time = `${m[4]}:${m[5]}`;
  const day = new Date(y, mo - 1, d).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diffDays = Math.round((today - day) / 86_400_000);
  if (diffDays === 0) return `今天 ${time}`;
  if (diffDays === 1) return `昨天 ${time}`;
  if (y === now.getFullYear()) return `${pad2(mo)}/${pad2(d)} ${time}`;
  return `${y}/${pad2(mo)}/${pad2(d)} ${time}`;
}
