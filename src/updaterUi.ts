import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, Update } from "@tauri-apps/plugin-updater";
import { choiceDialog } from "./dialogs";
import { checkboxValue } from "./formControls";
import { addLog } from "./logs";
import { state } from "./state";
import {
  friendlyUpdateError,
  isBusyPhase,
  isNetworkUpdateError,
  isPrereleaseVersion,
  PRERELEASE_NOTICE,
  progressLabel,
  releaseNotes,
  updateTitle,
} from "./updater";

/* ---------- App Update (版本與更新) ---------- */
export const UPDATE_DIALOG_CHOICES = [
  { label: "稍後", value: "later" },
  { label: "立即更新", value: "install", primary: true },
] as const satisfies readonly { label: string; value: string; primary?: boolean }[];

let appVersion = "";
let appVersionText: HTMLElement | null;
let updateStatusText: HTMLElement | null;
let btnCheckUpdate: HTMLButtonElement | null;
let startupRetryTimer: ReturnType<typeof setTimeout> | null = null;
let startupRetried = false;

const STARTUP_NETWORK_RETRY_MS = 30_000;

function setUpdateStatus(text: string) {
  if (updateStatusText) updateStatusText.textContent = text;
}

/** Release notes, prefixed with the pre-release notice and a warning when a relaunch would interrupt a game. */
function updateDialogBody(body: string | undefined, prerelease: boolean): string {
  const lines = [];
  if (prerelease) lines.push(PRERELEASE_NOTICE);
  if (isBusyPhase(state.lastKnownPhase)) lines.push("更新會關閉並重開 App，遊戲本身不受影響。");
  lines.push(releaseNotes(body));
  return lines.join("\n");
}

/** What `check_prerelease_update` returns: the plugin's update metadata plus the pre-release flag. */
interface PrereleaseUpdateMetadata {
  rid: number;
  currentVersion: string;
  version: string;
  date?: string;
  body?: string;
  rawJson: Record<string, unknown>;
  prerelease: boolean;
}

/**
 * Stable channel (default): the plugin's own `releases/latest` manifest, untouched.
 * Pre-release channel (opt-in): the backend picks the newest published release,
 * pre-releases included, and hands back an `Update` the plugin can install.
 */
async function findUpdate(): Promise<{ update: Update; prerelease: boolean } | null> {
  if (!checkboxValue("cfgUpdatePrerelease", false)) {
    const update = await check();
    return update ? { update, prerelease: isPrereleaseVersion(update.version) } : null;
  }
  const meta = await invoke<PrereleaseUpdateMetadata | null>("check_prerelease_update");
  if (!meta) return null;
  return {
    update: new Update(meta),
    prerelease: meta.prerelease || isPrereleaseVersion(meta.version),
  };
}

/**
 * Ask the updater once. `silent` is the startup probe: it only reports through the
 * status line and the log page, and still opens the dialog when a release exists.
 */
async function checkForUpdate(silent: boolean) {
  if (!silent) {
    startupRetried = true;
    if (startupRetryTimer !== null) {
      clearTimeout(startupRetryTimer);
      startupRetryTimer = null;
    }
  }
  const restoreFocusToButton = !silent && document.activeElement === btnCheckUpdate;
  if (btnCheckUpdate) btnCheckUpdate.disabled = true;
  if (!silent) setUpdateStatus("檢查中…");
  try {
    const found = await findUpdate();
    if (!found) {
      setUpdateStatus("已是最新版本");
      if (silent) addLog("sys", "已是最新版本", appVersion ? `目前版本 v${appVersion}` : "已是最新版本");
      return;
    }
    const { update, prerelease } = found;
    const title = updateTitle(update.version, prerelease);
    setUpdateStatus(title);
    const choice = await choiceDialog(title, updateDialogBody(update.body, prerelease), [
      ...UPDATE_DIALOG_CHOICES,
    ]);
    if (choice === "install") await installUpdate(update);
    // User deferred: release the backend resource so the downloaded bytes are not held.
    else update.close().catch(() => {});
  } catch (err) {
    const raw = String(err);
    const message = friendlyUpdateError(raw);
    setUpdateStatus(message);
    if (silent) {
      addLog("sys", message, raw);
      // Right after boot, Wi-Fi/DHCP/DNS may still be coming up: retry once silently.
      if (!startupRetried && isNetworkUpdateError(raw)) {
        startupRetried = true;
        startupRetryTimer = setTimeout(() => {
          startupRetryTimer = null;
          checkForUpdate(true).catch(console.error);
        }, STARTUP_NETWORK_RETRY_MS);
      }
    }
  } finally {
    if (btnCheckUpdate) {
      btnCheckUpdate.disabled = false;
      if (restoreFocusToButton && (!document.activeElement || document.activeElement === document.body)) {
        btnCheckUpdate.focus();
      }
    }
  }
}

/** Download + install, then relaunch. Any failure leaves the app running and the button usable. */
async function installUpdate(update: Update) {
  let downloaded = 0;
  let total: number | undefined;
  try {
    await update.downloadAndInstall((event) => {
      if (event.event === "Started") {
        total = event.data.contentLength;
      } else if (event.event === "Progress") {
        downloaded += event.data.chunkLength;
      } else {
        setUpdateStatus("安裝中…");
        return;
      }
      setUpdateStatus(progressLabel(downloaded, total));
    });
    setUpdateStatus("安裝中…");
    await relaunch();
  } catch (err) {
    setUpdateStatus(friendlyUpdateError(String(err)));
    addLog("err", "更新失敗", String(err));
  }
}

export function initUpdaterUi() {
  appVersionText = document.getElementById("appVersionText");
  updateStatusText = document.getElementById("updateStatusText");
  btnCheckUpdate = document.getElementById("btnCheckUpdate") as HTMLButtonElement | null;
  getVersion()
    .then((version) => {
      appVersion = version;
      if (appVersionText) appVersionText.textContent = `v${version}`;
    })
    .catch((err) => console.warn("Could not read app version:", err));
  btnCheckUpdate?.addEventListener("click", () => {
    checkForUpdate(false).catch(console.error);
  });
  // One background probe shortly after startup; it never interrupts the user
  // with a dialog unless a newer release really exists.
  setTimeout(() => {
    checkForUpdate(true).catch(console.error);
  }, 5000);
}
