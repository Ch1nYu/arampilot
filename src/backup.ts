import { invoke } from "@tauri-apps/api/core";
import { addLog, pad2 } from "./logs";

/* ---------- Confirm dialog & safety backup ---------- */
/** Local `YYYYMMDD-HHMMSS`, the stamp format the backend accepts for backup names. */
export function backupStamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(
    d.getMinutes()
  )}${pad2(d.getSeconds())}`;
}

/** How often the page asks for a daily snapshot; the backend writes one per ~20 h at most. */
const DAILY_BACKUP_CHECK_MS = 6 * 60 * 60 * 1000;
let dailyBackupError: string | null = null;

async function dailyBackup() {
  try {
    const path = await invoke<string | null>("daily_config_backup", { stamp: backupStamp() });
    dailyBackupError = null;
    if (path) addLog("sys", "已自動備份設定", path.split(/[\\/]/).pop() ?? path);
  } catch (err) {
    // Log a failing check once, not every few hours.
    const message = String(err);
    if (message !== dailyBackupError) addLog("err", "每日自動備份失敗", message);
    dailyBackupError = message;
  }
}

/** Back up once now (if due) and keep checking while the app runs from the tray. */
export function startDailyBackups() {
  void dailyBackup();
  setInterval(() => void dailyBackup(), DAILY_BACKUP_CHECK_MS);
}

/** Snapshot the saved config before a bulk edit; false (and logged) when the backup failed. */
export async function backupBeforeBulkEdit(reason: string, what: string): Promise<boolean> {
  try {
    await invoke("backup_config_snapshot", { reason, stamp: backupStamp() });
    return true;
  } catch (err) {
    addLog("err", `備份失敗，${what}已取消`, String(err));
    return false;
  }
}
