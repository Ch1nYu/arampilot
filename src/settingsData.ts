import { invoke } from "@tauri-apps/api/core";
import { backupStamp } from "./backup";
import { confirmDialog } from "./dialogs";
import { escapeHtml } from "./html";
import { addLog } from "./logs";
import {
  backupReasonLabel,
  formatBackupStamp,
  formatClock,
  formatDuration,
  phaseText,
} from "./settingsFormat";

/* ---------- Settings: 連線狀態 + 資料與備份 cards ---------- */

interface ConnectionHealth {
  connected: boolean;
  port: number | null;
  connectedSinceMs: number | null;
  wsConnected: boolean;
  wsSinceMs: number | null;
  reconnects: number;
  recentDrops: { atMs: number; reason: string }[];
  liveGameReachable: boolean;
  phase: string | null;
  appVersion: string;
}

interface BackupInfo {
  name: string;
  stamp: string;
  reason: string;
  modifiedMs: number;
  champions: number | null;
}

const HEALTH_REFRESH_MS = 5000;
/** Backups shown before 顯示全部. */
const BACKUPS_COLLAPSED = 5;

let showAllBackups = false;
let refreshTimer: ReturnType<typeof setInterval> | null = null;

function settingsVisible(): boolean {
  return document.getElementById("p-settings")?.classList.contains("on") ?? false;
}

function row(label: string, value: string, tone: "" | "ok" | "warn" = ""): string {
  const cls = tone ? ` class="health-${tone}"` : "";
  return `<div class="health-row"><span>${escapeHtml(label)}</span><b${cls}>${escapeHtml(value)}</b></div>`;
}

async function refreshHealth() {
  const box = document.getElementById("healthBody");
  if (!box) return;
  let h: ConnectionHealth;
  try {
    h = await invoke<ConnectionHealth>("get_connection_health");
  } catch (err) {
    box.innerHTML = `<div class="card-desc">讀不到連線狀態：${escapeHtml(String(err))}</div>`;
    return;
  }
  const now = Date.now();
  const rows = [
    row(
      "LoL 用戶端",
      h.connected
        ? `已連線（port ${h.port ?? "?"}${h.connectedSinceMs ? `，${formatDuration(now - h.connectedSinceMs)}` : ""}）`
        : "未連線",
      h.connected ? "ok" : "warn"
    ),
    row(
      "事件連線",
      h.wsConnected && h.wsSinceMs ? `正常（已連 ${formatDuration(now - h.wsSinceMs)}）` : h.connected ? "重新連線中" : "—",
      h.wsConnected ? "ok" : h.connected ? "warn" : ""
    ),
    row("目前階段", h.connected ? phaseText(h.phase) : "—"),
    row("遊戲內資料（2999）", h.liveGameReachable ? "可讀取" : "遊戲中才會有"),
    row("本次啟動重連次數", String(h.reconnects)),
    row("App 版本", h.appVersion ? `v${h.appVersion}` : "—"),
  ];
  const drops = h.recentDrops.length
    ? `<div class="health-drops"><div class="card-desc">最近的中斷</div>${h.recentDrops
        .map((d) => `<div class="health-drop"><span>${escapeHtml(formatClock(d.atMs))}</span><span>${escapeHtml(d.reason)}</span></div>`)
        .join("")}</div>`
    : `<div class="card-desc health-drops">本次啟動沒有中斷紀錄。</div>`;
  box.innerHTML = rows.join("") + drops;
}

async function refreshBackups() {
  const list = document.getElementById("backupList");
  if (!list) return;
  let backups: BackupInfo[];
  try {
    backups = await invoke<BackupInfo[]>("list_config_backups");
  } catch (err) {
    list.innerHTML = `<div class="card-desc">讀不到備份清單：${escapeHtml(String(err))}</div>`;
    return;
  }
  if (backups.length === 0) {
    list.innerHTML = `<div class="card-desc">還沒有備份。開著「每日自動備份」時每天會備份一份；匯入設定、專精初排、重置排序前也會先備份。</div>`;
    return;
  }
  const shown = showAllBackups ? backups : backups.slice(0, BACKUPS_COLLAPSED);
  list.innerHTML =
    shown
      .map(
        (b) => `<div class="backup-row">
          <div class="backup-meta"><b>${escapeHtml(formatBackupStamp(b.stamp))}</b><span>${escapeHtml(backupReasonLabel(b.reason))}${
            b.champions === null ? " · 檔案無法讀取" : ` · ${b.champions} 隻英雄`
          }</span></div>
          <button class="btn" data-restore="${escapeHtml(b.name)}"${b.champions === null ? " disabled" : ""}>還原</button>
        </div>`
      )
      .join("") +
    (backups.length > BACKUPS_COLLAPSED
      ? `<button class="btn backup-more" id="btnBackupMore">${showAllBackups ? "收起" : `顯示全部 ${backups.length} 份`}</button>`
      : "");
}

async function restoreBackup(name: string, label: string) {
  const ok = await confirmDialog(
    "還原這份備份？",
    `會用 ${label} 的備份整份取代目前設定，包含英雄排序、排序存檔與所有開關。\n還原前的設定會先另存一份備份，之後可以再還原回來。`,
    "還原"
  );
  if (!ok) return;
  try {
    // Land every queued write first: one finishing after the restore would put the old settings back.
    await deps.settleSaves();
    await invoke<string>("restore_config_backup", { name, stamp: backupStamp() });
  } catch (err) {
    addLog("err", "還原設定備份失敗", String(err));
  }
  void refreshBackups();
}

async function exportDiagnostics(btn: HTMLButtonElement) {
  btn.disabled = true;
  try {
    const r = await invoke<{ path: string; redactions: number }>("export_diagnostics", { stamp: backupStamp() });
    addLog("act", "已匯出診斷資料", `${r.path}（遮罩 ${r.redactions} 處個資，沒有上傳）`);
  } catch (err) {
    addLog("err", "匯出診斷資料失敗", String(err));
  } finally {
    btn.disabled = false;
  }
}

async function backupNow(btn: HTMLButtonElement) {
  btn.disabled = true;
  try {
    const path = await invoke<string>("backup_config_snapshot", { reason: "manual", stamp: backupStamp() });
    addLog("act", "已手動備份設定", path.split(/[\\/]/).pop() ?? path);
  } catch (err) {
    addLog("err", "手動備份失敗", String(err));
  } finally {
    btn.disabled = false;
  }
  void refreshBackups();
}

function openFolder(kind: "data" | "backups") {
  invoke<string>("open_data_folder", { kind }).catch((err) => addLog("err", "開啟資料夾失敗", String(err)));
}

/** Refresh both cards when the settings page is opened. */
export function onSettingsShown() {
  void refreshHealth();
  void refreshBackups();
}

export interface SettingsDataDeps {
  /** Write a pending debounced edit and wait for every queued write to finish. */
  settleSaves: () => Promise<void>;
}
let deps: SettingsDataDeps = { settleSaves: async () => {} };

export function initSettingsData(d: SettingsDataDeps) {
  deps = d;
  document.getElementById("btnHealthRefresh")?.addEventListener("click", () => void refreshHealth());
  document.getElementById("btnExportDiag")?.addEventListener("click", (e) => {
    void exportDiagnostics(e.currentTarget as HTMLButtonElement);
  });
  document.getElementById("btnOpenDataDir")?.addEventListener("click", () => openFolder("data"));
  document.getElementById("btnOpenBackupDir")?.addEventListener("click", () => openFolder("backups"));
  document.getElementById("btnBackupNow")?.addEventListener("click", (e) => {
    void backupNow(e.currentTarget as HTMLButtonElement);
  });
  document.getElementById("backupList")?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("#btnBackupMore")) {
      showAllBackups = !showAllBackups;
      void refreshBackups();
      return;
    }
    const btn = target.closest<HTMLButtonElement>("button[data-restore]");
    if (!btn || btn.disabled) return;
    const label = btn.closest(".backup-row")?.querySelector("b")?.textContent ?? btn.dataset.restore ?? "";
    void restoreBackup(btn.dataset.restore ?? "", label);
  });
  invoke<string>("get_data_folder")
    .then((path) => {
      const el = document.getElementById("dataDirPath");
      if (el) {
        el.textContent = path;
        el.title = path;
      }
    })
    .catch(() => {});
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if (settingsVisible()) void refreshHealth();
  }, HEALTH_REFRESH_MS);
}
