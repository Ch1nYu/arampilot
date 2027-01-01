pub mod app_update;
mod client_panel;
mod client_window;
pub mod config;
pub mod dev_restart;
pub mod engine;
pub mod fatal;
pub mod icon_cache;
mod icon_thumb;
pub mod lcu;
pub mod livegame;
pub mod postgame;
pub mod single_instance;
mod bench;
mod game_data;
mod invites;
mod health;
mod match_history;
mod minimize;
mod ranking_versions;
pub mod social;
mod sound;
pub mod modes;

use config::{AppConfig, ConfigManager, SaveError};
use engine::{
    BenchDecision, CardDecision, ChampSelectRuleEngine, ChampSelectSessionTracker, TradeDecision,
};
use bench::*;
use lcu::{ChampionItem, ConnectionStatus, LcuManager};
use livegame::LiveGamePoller;
use std::sync::Arc;
use std::time::Instant;
use tauri::async_runtime::spawn;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Listener, Manager, State, Wry};
use tokio::sync::RwLock;

type SharedLcu = Arc<LcuManager>;
type SharedConfig = Arc<RwLock<AppConfig>>;
type SharedTracker = Arc<tokio::sync::Mutex<ChampSelectSessionTracker>>;

/// Identity of the currently logged-in LoL account, shown in the UI. Settings
/// and rankings belong to this computer, not to the account.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct ActiveAccount {
    pub puuid: String,
    /// `gameName#tagLine` (falls back to legacy `displayName`).
    pub display_name: String,
}

type SharedAccount = Arc<RwLock<Option<ActiveAccount>>>;

/// Detect the logged-in account for display only.
///
/// Runs on every LCU connect; a no-op while the same account is active. It
/// never loads or swaps the config: `config.json` is the same for every account.
async fn sync_active_account(
    app: &tauri::AppHandle,
    lcu: &SharedLcu,
    account_lock: &SharedAccount,
) -> bool {
    let Some(raw) = lcu.fetch_current_summoner().await else {
        return false;
    };
    let Some(info) = lcu::parse_account_identity(&raw) else {
        return false;
    };
    let account = ActiveAccount {
        puuid: info.puuid.clone(),
        display_name: info.display_name.clone(),
    };
    let already_current = {
        let mut acc = account_lock.write().await;
        if acc.as_ref().map(|a| a.puuid.as_str()) == Some(info.puuid.as_str()) {
            true
        } else {
            *acc = Some(account.clone());
            false
        }
    };
    if already_current {
        return true;
    }

    let _ = app.emit("account-changed", &account);
    let _ = app.emit(
        "lcu-log",
        serde_json::json!({
            "kind": "sys",
            "title": "目前帳號",
            "reason": account.display_name,
        }),
    );
    true
}

/// The client often reports its port before the summoner is loaded: keep
/// trying for ~30s so the account name appears without an LCU reconnect.
fn retry_account_sync(
    app: tauri::AppHandle,
    lcu: SharedLcu,
    account_lock: SharedAccount,
) {
    spawn(async move {
        for _ in 0..15 {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            if !lcu.is_connected().await {
                return;
            }
            if sync_active_account(&app, &lcu, &account_lock).await {
                return;
            }
        }
    });
}

/// Backend-owned champ select state pushed to the overview card.
///
/// The frontend renders the verdicts instead of recomputing them, so the UI and
/// the rule engine can never disagree about what the backend decided.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct ChampSelectUiState {
    pub manual_hold_champ_id: Option<i32>,
    pub bench_retry_target: Option<i32>,
    pub bench_verdict: Option<String>,
    pub trade_verdict: Option<String>,
    pub allied_puuids: Vec<String>,
    pub allied_summoner_ids: Vec<i64>,
    /// `lcu-assist` payloads still on offer, for a window that missed the events.
    pub assists: Vec<serde_json::Value>,
}

/// Snapshot the tracker as the serializable overview state.
fn champ_select_ui_state(tr: &ChampSelectSessionTracker) -> ChampSelectUiState {
    ChampSelectUiState {
        manual_hold_champ_id: tr.manual_bench_hold,
        bench_retry_target: tr.bench_job.champ_id(),
        bench_verdict: tr.last_bench_verdict.clone(),
        trade_verdict: tr.last_trade_verdict.clone(),
        allied_puuids: tr.allied_puuids.iter().cloned().collect(),
        allied_summoner_ids: tr.allied_summoner_ids.iter().copied().collect(),
        assists: tr.assists.payloads(),
    }
}

/// Push the current champ select state to the frontend.
fn emit_champ_select_state(app_handle: &tauri::AppHandle, tr: &ChampSelectSessionTracker) {
    let _ = app_handle.emit("lcu-champ-select-state", champ_select_ui_state(tr));
}

/// Emit one assist suggestion. The frontend shows it with a one-click button;
/// the backend only acts on it by itself when the matching opt-in automation
/// (e.g. `auto_bench_execute`) is enabled. The tracker keeps what is on offer.
fn emit_lcu_assist(
    app_handle: &tauri::AppHandle,
    tr: &mut ChampSelectSessionTracker,
    payload: serde_json::Value,
) {
    tr.assists.note(&payload);
    let _ = app_handle.emit("lcu-assist", payload);
}

/// Every suggestion belongs to one champ select session: drop them all when it ends.
fn emit_assist_clear_all(app_handle: &tauri::AppHandle, tr: &mut ChampSelectSessionTracker) {
    emit_lcu_assist(
        app_handle,
        tr,
        serde_json::json!({ "kind": "clear", "target": "all" }),
    );
}

/// Reset the champ select tracker and tell the frontend the card is idle again.
async fn reset_champ_select_tracker(app_handle: &tauri::AppHandle, tracker_lock: &SharedTracker) {
    let mut tr = tracker_lock.lock().await;
    emit_event_timing_summary(app_handle, &tr);
    tr.reset();
    emit_champ_select_state(app_handle, &tr);
    emit_assist_clear_all(app_handle, &mut tr);
}

/// Log how long this session's champ-select events took, once, before the tracker resets.
fn emit_event_timing_summary(app_handle: &tauri::AppHandle, tr: &ChampSelectSessionTracker) {
    if let Some(summary) = tr.event_timing.summary() {
        let _ = app_handle.emit(
            "lcu-log",
            serde_json::json!({
                "kind": "sys",
                "title": "選角事件處理耗時",
                "reason": summary
            }),
        );
    }
}

const TRAY_TOOLTIP_IDLE: &str = "ARAMPilot — 等待客戶端...";

/// Menu item handles the backend keeps in sync with the live `AppConfig`.
struct TrayHandles {
    status_lcu: MenuItem<Wry>,
    status_phase: MenuItem<Wry>,
    accept: CheckMenuItem<Wry>,
    card: CheckMenuItem<Wry>,
    bench: CheckMenuItem<Wry>,
    trade: CheckMenuItem<Wry>,
    chat: CheckMenuItem<Wry>,
    ff: CheckMenuItem<Wry>,
    tray: TrayIcon<Wry>,
}

/// Mirror every automation switch into the tray check marks.
fn sync_tray_checks(app: &tauri::AppHandle, cfg: &AppConfig) {
    let Some(handles) = app.try_state::<TrayHandles>() else {
        return;
    };
    let _ = handles.accept.set_checked(cfg.auto_accept);
    let _ = handles.card.set_checked(cfg.aram_settings.auto_card_select && cfg.mayhem_settings.auto_card_select);
    let _ = handles.bench.set_checked(cfg.aram_settings.auto_bench_swap && cfg.mayhem_settings.auto_bench_swap);
    let _ = handles.trade.set_checked(cfg.aram_settings.auto_trade && cfg.mayhem_settings.auto_trade);
    let _ = handles.chat.set_checked(cfg.auto_chat_on_swap);
    let _ = handles.ff.set_checked(cfg.ff_reminder);
}

/// Translate a gameflow phase into the tray wording.
fn tray_phase_label(phase: Option<&str>) -> &str {
    match phase {
        Some("Lobby") => "大廳",
        Some("Matchmaking") => "配對中",
        Some("ReadyCheck") => "接受對戰",
        Some("ChampSelect") => "選角",
        Some("InProgress") => "遊戲中",
        Some("EndOfGame") => "結算",
        Some("None") | Some("") | None => "待機",
        Some(other) => other,
    }
}

/// Whether a queue ID belongs to ARAM: Mayhem (standard 2400, tournament 2410, custom 3270).
pub fn is_mayhem_queue(queue_id: Option<i32>) -> bool {
    matches!(queue_id, Some(2400 | 2410 | 3270))
}

/// Whether champ select came from matchmaking (ARAM, clash, Mayhem), not a custom lobby.
fn is_matchmade_queue(raw_session_queue_id: Option<i64>) -> bool {
    matches!(raw_session_queue_id, Some(450 | 720 | 721 | 2400 | 2410))
}

/// Remember a secondary spell the player picked in the client, save it, and
/// push the new config to the UI so its own next save keeps it.
async fn remember_client_spell(
    app: tauri::AppHandle,
    config_lock: SharedConfig,
    champ_id: i32,
    spell_id: i32,
) {
    let mut live = config_lock.write().await;
    if !live.remember_secondary_spell(champ_id, spell_id) {
        return;
    }
    let champ_name = live
        .aram_profile
        .iter()
        .find(|c| c.id == champ_id)
        .map(|c| c.name.clone())
        .unwrap_or_else(|| format!("ID:{}", champ_id));
    let is_default = spell_id == live.aram_settings.default_secondary_spell
        && spell_id == live.mayhem_settings.default_secondary_spell;
    // Write before releasing the lock, as the tray toggles do.
    let snapshot = live.clone();
    let saved = ConfigManager::new().save(&snapshot);
    drop(live);
    let (kind, title, reason) = match saved {
        Ok(_) if is_default => (
            "act",
            "已記住英雄副技能",
            format!("{}改回預設副技能 {}", champ_name, engine::spell_name(spell_id)),
        ),
        Ok(_) => (
            "act",
            "已記住英雄副技能",
            format!("{}下次自動帶 {}", champ_name, engine::spell_name(spell_id)),
        ),
        Err(err) => (
            "err",
            "英雄副技能未儲存",
            format!("{} 的 {} 本次執行已記住，但沒有寫入設定檔：{}", champ_name, engine::spell_name(spell_id), err),
        ),
    };
    let _ = app.emit("lcu-log", serde_json::json!({ "kind": kind, "title": title, "reason": reason }));
    let _ = app.emit("config-updated", &snapshot);
}

/// Whether a queue ID belongs to ARAM (standard 450, clash 720/721, bot 860, custom 3200/3210/3220/3230).
pub fn is_aram_queue(queue_id: Option<i32>) -> bool {
    matches!(
        queue_id,
        Some(450 | 720 | 721 | 860 | 3200 | 3210 | 3220 | 3230)
    )
}

/// Refresh the tray status rows and the icon tooltip.
fn update_tray_status(
    app: &tauri::AppHandle,
    connected: bool,
    port: Option<u16>,
    phase: Option<&str>,
    queue: modes::QueueInfo,
) {
    let Some(handles) = app.try_state::<TrayHandles>() else {
        return;
    };

    let (lcu_text, phase_text) = if connected {
        (
            format!(
                "LCU：已連線 (Port {})",
                port.map(|p| p.to_string()).unwrap_or_default()
            ),
            format!(
                "狀態：{} · {}",
                tray_phase_label(phase),
                queue.kind().label()
            ),
        )
    } else {
        (
            "LCU：等待客戶端...".to_string(),
            "狀態：等待連線".to_string(),
        )
    };

    let _ = handles.status_lcu.set_text(&lcu_text);
    let _ = handles.status_phase.set_text(&phase_text);
    let tooltip = format!(
        "ARAMPilot — {}",
        phase_text.strip_prefix("狀態：").unwrap_or(&phase_text)
    );
    let _ = handles.tray.set_tooltip(Some(&tooltip));
}

/// Bring the main window back from the tray, creating the WebView lazily if it
/// was never opened (`--minimized`) or was destroyed when retreating to tray.
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }

    let Ok(main_window) = tauri::WebviewWindowBuilder::new(
        app,
        "main",
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("ARAMPilot")
    .inner_size(1160.0, 700.0)
    .min_inner_size(960.0, 620.0)
    .resizable(true)
    .decorations(false)
    .transparent(false)
    .disable_drag_drop_handler()
    .build()
    else {
        return;
    };

    if let Some(icon) = app.default_window_icon().cloned() {
        let _ = main_window.set_icon(icon);
    }

    let ui_scale = app
        .try_state::<SharedConfig>()
        .and_then(|s| s.try_read().ok().map(|c| c.ui_scale))
        .unwrap_or(1.0);
    let _ = main_window.set_zoom(config::clamp_ui_scale(ui_scale));

    let config_for_close = app.try_state::<SharedConfig>().map(|s| Arc::clone(s.inner()));
    let window_for_close = main_window.clone();
    let window_for_resize = main_window.clone();
    let last_maximized = Arc::new(std::sync::atomic::AtomicBool::new(
        main_window.is_maximized().unwrap_or(false),
    ));
    main_window.on_window_event(move |event| match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let config_lock = config_for_close.clone();
            let window = window_for_close.clone();
            spawn(async move {
                let close_to_tray = match config_lock {
                    Some(lock) => lock.read().await.close_to_tray,
                    None => true,
                };
                if close_to_tray {
                    let _ = window.destroy();
                } else {
                    window.app_handle().exit(0);
                }
            });
        }
        tauri::WindowEvent::Resized(_) => {
            let maximized = window_for_resize.is_maximized().unwrap_or(false);
            if last_maximized.swap(maximized, std::sync::atomic::Ordering::Relaxed) != maximized {
                let _ = window_for_resize.emit("window-maximized", maximized);
            }
        }
        _ => {}
    });

    let _ = main_window.set_focus();
}

/// What one tray click changed.
struct TrayToggle {
    label: &'static str,
    enabled: bool,
    snapshot: AppConfig,
    saved: Result<(), SaveError>,
}

/// Flip the setting behind one `toggle_*` item and persist it; `None` for an unknown id.
async fn apply_tray_toggle(
    config_lock: &SharedConfig,
    lcu: &SharedLcu,
    poller: &Arc<LiveGamePoller>,
    id: &str,
) -> Option<TrayToggle> {
    // Read-modify-write under the config write lock, so a UI save landing in
    // between is never overwritten with a stale copy.
    let mut live = config_lock.write().await;
    let before = live.clone();
    // The switch takes effect in memory even if the file write fails, so the
    // user can always turn automation off for this run.
    let cfg = &mut *live;

    // Both ARAM and Mayhem follow the tray toggle so the modes never drift apart.
    let (label, enabled) = match id {
        "toggle_accept" => {
            cfg.auto_accept = !cfg.auto_accept;
            ("自動接受對戰", cfg.auto_accept)
        }
        "toggle_card" => {
            let next = !(cfg.aram_settings.auto_card_select && cfg.mayhem_settings.auto_card_select);
            cfg.aram_settings.auto_card_select = next;
            cfg.mayhem_settings.auto_card_select = next;
            ("選卡建議", next)
        }
        "toggle_bench" => {
            let next = !(cfg.aram_settings.auto_bench_swap && cfg.mayhem_settings.auto_bench_swap);
            cfg.aram_settings.auto_bench_swap = next;
            cfg.mayhem_settings.auto_bench_swap = next;
            ("板凳建議", next)
        }
        "toggle_trade" => {
            let next = !(cfg.aram_settings.auto_trade && cfg.mayhem_settings.auto_trade);
            cfg.aram_settings.auto_trade = next;
            cfg.mayhem_settings.auto_trade = next;
            ("換角建議", next)
        }
        "toggle_chat" => {
            cfg.auto_chat_on_swap = !cfg.auto_chat_on_swap;
            ("換角成功後自動發話", cfg.auto_chat_on_swap)
        }
        "toggle_ff" => {
            cfg.ff_reminder = !cfg.ff_reminder;
            ("8:00 安全投降提醒", cfg.ff_reminder)
        }
        _ => return None,
    };

    // Write the file before releasing the config lock, so two writers can never
    // land on disk in the opposite order from memory.
    let snapshot = live.clone();
    let saved = ConfigManager::new().save(&snapshot);
    drop(live);
    apply_reminder_change(&before, &snapshot, lcu, poller, config_lock);
    Some(TrayToggle { label, enabled, snapshot, saved })
}

/// Apply one `toggle_*` click and mirror it everywhere.
async fn handle_tray_toggle(
    app: &tauri::AppHandle,
    config_lock: &SharedConfig,
    id: &str,
) {
    let lcu = app.state::<SharedLcu>().inner().clone();
    let poller = app.state::<Arc<LiveGamePoller>>().inner().clone();
    let Some(TrayToggle { label, enabled, snapshot, saved }) =
        apply_tray_toggle(config_lock, &lcu, &poller, id).await
    else {
        return;
    };
    if let Err(err) = saved {
        let _ = app.emit(
            "lcu-log",
            serde_json::json!({
                "kind": "err",
                "title": "系統匣切換未儲存",
                "reason": format!("{label} 本次執行已生效，但沒有寫入設定檔：{err}"),
            }),
        );
    }
    sync_tray_checks(app, &snapshot);
    let _ = app.emit("config-updated", &snapshot);
    let _ = app.emit(
        "lcu-log",
        serde_json::json!({
            "kind": "sys",
            "title": "系統匣快速切換",
            "reason": format!("{} → {}", label, if enabled { "開啟" } else { "關閉" }),
        }),
    );
}

#[tauri::command]
async fn get_connection_status(state: State<'_, SharedLcu>) -> Result<ConnectionStatus, String> {
    let auth = state.get_auth().await;
    Ok(ConnectionStatus {
        connected: auth.is_some(),
        port: auth.map(|a| a.port),
        resync: false,
    })
}

#[tauri::command]
async fn get_champions(state: State<'_, SharedLcu>) -> Result<Vec<ChampionItem>, String> {
    state.fetch_champions().await
}

#[tauri::command]
async fn get_champion_mastery(
    state: State<'_, SharedLcu>,
) -> Result<Vec<lcu::ChampionMasteryItem>, String> {
    state.fetch_champion_mastery().await
}

#[tauri::command]
async fn get_current_queue_id(state: State<'_, SharedLcu>) -> Result<Option<i32>, String> {
    Ok(state.fetch_current_queue_id().await)
}

#[tauri::command]
async fn get_gameflow_phase(state: State<'_, SharedLcu>) -> Result<Option<String>, String> {
    Ok(state.fetch_gameflow_phase().await)
}

/// The running game as the overview shows it.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct CurrentMatch {
    /// 0 when neither champ select nor the client named the own champion.
    champion_id: u32,
    queue_id: Option<i32>,
    game_id: Option<u64>,
}

/// Merge the collected record with the gameflow session; the record wins, the
/// session fills what is missing (app started mid-game, or a mode the match
/// history does not collect).
fn build_current_match(
    record: Option<&match_history::MatchRecord>,
    session: Option<&serde_json::Value>,
    own_puuid: Option<&str>,
) -> CurrentMatch {
    let champion_id = record
        .and_then(|r| r.champion_id)
        .and_then(|id| u32::try_from(id).ok())
        .filter(|id| *id > 0)
        .or_else(|| Some(session_own_champion(session?, own_puuid?)))
        .unwrap_or(0);
    CurrentMatch {
        champion_id,
        queue_id: record
            .and_then(|r| r.queue_id)
            .or_else(|| lcu::resolve_queue_id_from_session_or_lobby(session, None)),
        game_id: record
            .and_then(|r| r.game_id)
            .or_else(|| session.and_then(session_game_id))
            .and_then(|id| u64::try_from(id).ok()),
    }
}

/// Read-only: champion, queue and game id of the running game, `None` outside
/// one. Lives in the backend so it survives the window being destroyed in the tray.
#[tauri::command]
async fn get_current_match(state: State<'_, SharedLcu>) -> Result<Option<CurrentMatch>, String> {
    let phase = state.fetch_gameflow_phase().await;
    if phase.as_deref().map(match_step) != Some(MatchStep::Started) {
        return Ok(None);
    }
    let record = MATCHES.lock().ok().and_then(|m| m.current().cloned());
    let complete = record
        .as_ref()
        .is_some_and(|r| r.champion_id.is_some() && r.queue_id.is_some() && r.game_id.is_some());
    if complete {
        return Ok(Some(build_current_match(record.as_ref(), None, None)));
    }
    let session = state.fetch_gameflow_session().await;
    let puuid = match record.as_ref().and_then(|r| r.puuid.clone()) {
        Some(puuid) => Some(puuid),
        None => own_puuid(&state).await,
    };
    Ok(Some(build_current_match(record.as_ref(), session.as_ref(), puuid.as_deref())))
}

#[tauri::command]
async fn get_champ_select_session(
    state: State<'_, SharedLcu>,
) -> Result<Option<serde_json::Value>, String> {
    Ok(state.fetch_champ_select_session().await.ok())
}

#[tauri::command]
async fn get_app_config(state: State<'_, SharedConfig>) -> Result<AppConfig, String> {
    Ok(state.read().await.clone())
}

/// Run an imported JSON file through the same upgrade as a file loaded at
/// startup (mode rows, ARAM / Mayhem fill-in, reminder lead), so an import
/// can never widen an automation that the old file kept narrow.
#[tauri::command]
fn normalize_config_json(json: String) -> Result<AppConfig, String> {
    let mut cfg = config::parse_config(&json).map_err(|e| e.to_string())?;
    cfg.sanitize();
    Ok(cfg)
}

/// `save_app_config` error. `kind` lets the frontend tell the outcomes apart
/// without matching on text; `message` is exactly what it logs.
#[derive(Debug, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum SaveConfigError {
    /// The unreadable-config guard refused the write.
    LoadRefused { message: String },
    /// Serializing or writing the file failed.
    WriteFailed { message: String },
}

#[tauri::command]
async fn save_app_config(
    app: tauri::AppHandle,
    state: State<'_, SharedConfig>,
    new_config: AppConfig,
) -> Result<(), SaveConfigError> {
    let mut sanitized = new_config;
    // The page edits the current mode model; a save is never an old file.
    sanitized.mode_model = modes::MODE_MODEL;
    sanitized.sanitize();
    sanitized.automation_paused = !sanitized.master_enabled;
    // Hold the config write lock through the file write, so a tray toggle
    // racing this save can never leave an older copy on disk than in memory.
    // Memory follows the UI even when the write fails (reported to the UI), so
    // switching automation off always takes effect for this run.
    let mut live = state.write().await;
    let saved = ConfigManager::new().save(&sanitized);
    if matches!(saved, Err(SaveError::LoadRefused)) {
        sanitized.master_enabled = false;
    }
    let auto_start_changed = live.auto_start != sanitized.auto_start;
    let before = std::mem::replace(&mut *live, sanitized.clone());
    // Saves fire every few hundred ms while dragging; only touch the Run key
    // when the switch itself flips. Requested under the lock so requests keep
    // the order of the config changes (the request never blocks on reg.exe).
    let auto_start_plan = if auto_start_changed {
        Some(config::sync_windows_auto_start(sanitized.auto_start, true))
    } else {
        None
    };
    drop(live);
    if auto_start_plan == Some(config::AutoStartSyncPlan::SkipDevBuild) {
        let _ = app.emit(
            "lcu-log",
            serde_json::json!({
                "kind": "skip",
                "title": "開發伺服器模式不寫入開機自啟",
                "reason": "pnpm tauri dev 依賴本機開發伺服器，重開機後無法連線；設定已儲存，請由安裝版或獨立建置版同步開機自啟",
            }),
        );
    }
    sync_tray_checks(&app, &sanitized);
    apply_reminder_change(
        &before,
        &sanitized,
        app.state::<SharedLcu>().inner(),
        app.state::<Arc<LiveGamePoller>>().inner(),
        state.inner(),
    );
    saved.map_err(|err| match err {
        SaveError::LoadRefused => SaveConfigError::LoadRefused {
            message: config::LOAD_FAILED_SAVE_REFUSED.to_string(),
        },
        SaveError::Write(message) => SaveConfigError::WriteFailed { message },
    })
}

/// 試聽: the surrender-reminder sound, exactly as a game would play it.
#[tauri::command]
fn play_alert_sound() {
    sound::play_alert();
}

/// Snapshot one ranking save into its own version history (not `backups/`).
/// `Ok(false)` when it equals the newest version, so nothing was added.
#[tauri::command]
fn push_ranking_version(
    save_id: String,
    stamp: String,
    reason: String,
    note: Option<String>,
    items: Vec<config::ChampionProfileItem>,
) -> Result<bool, String> {
    ranking_versions::push_version(
        &config::app_data_dir(),
        &save_id,
        &stamp,
        &reason,
        note.as_deref().unwrap_or(""),
        items,
    )
}

#[tauri::command]
fn list_ranking_versions(save_id: String) -> Result<Vec<ranking_versions::RankingVersionMeta>, String> {
    ranking_versions::list_versions(&config::app_data_dir(), &save_id)
}

/// The ranking in one version; the frontend loads it into the working ranking
/// and autosaves, so the config file is never replaced here.
#[tauri::command]
fn read_ranking_version(save_id: String, version_id: String) -> Result<Vec<config::ChampionProfileItem>, String> {
    ranking_versions::read_version(&config::app_data_dir(), &save_id, &version_id)
}

#[tauri::command]
fn delete_ranking_versions(save_id: String) -> Result<(), String> {
    ranking_versions::delete_versions(&config::app_data_dir(), &save_id)
}

#[tauri::command]
async fn get_active_account(state: State<'_, SharedAccount>) -> Result<Option<ActiveAccount>, String> {
    Ok(state.read().await.clone())
}

/// 打開 LoL 用戶端 (tray menu; the overview can mount a button for it again).
#[tauri::command]
async fn open_lol_client(app: tauri::AppHandle, lcu: State<'_, SharedLcu>) -> Result<(), String> {
    minimize::open_client(&app, &lcu).await
}

/// Accept the ready check from the app's panel.
#[tauri::command]
async fn ready_check_accept(app: tauri::AppHandle, lcu: State<'_, SharedLcu>) -> Result<(), String> {
    let result = lcu.accept_ready_check().await;
    let (kind, title, reason) = match &result {
        Ok(()) => ("act", "已手動接受對戰", "POST /lol-matchmaking/v1/ready-check/accept".to_string()),
        Err(e) => ("err", "手動接受對戰失敗", e.clone()),
    };
    let _ = app.emit("lcu-log", serde_json::json!({ "kind": kind, "title": title, "reason": reason }));
    result
}

/// Decline the ready check from the app's panel.
#[tauri::command]
async fn ready_check_decline(app: tauri::AppHandle, lcu: State<'_, SharedLcu>) -> Result<(), String> {
    let result = lcu.decline_ready_check().await;
    let (kind, title, reason) = match &result {
        Ok(()) => ("act", "已拒絕對戰", "POST /lol-matchmaking/v1/ready-check/decline".to_string()),
        Err(e) => ("err", "拒絕對戰失敗", e.clone()),
    };
    let _ = app.emit("lcu-log", serde_json::json!({ "kind": kind, "title": title, "reason": reason }));
    result
}

/// What the overview's client panel needs when the page opens.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ClientPanelState {
    /// 藏起客戶端 can work on this computer (Windows, hooks installed).
    hide_supported: bool,
    /// Client windows the app hid right now.
    hidden_windows: usize,
    ready_check: client_panel::ReadyCheckView,
}

#[tauri::command]
fn get_client_panel_state() -> ClientPanelState {
    ClientPanelState {
        hide_supported: minimize::hide_supported(),
        hidden_windows: client_window::hidden_windows().len(),
        ready_check: client_panel::current(),
    }
}

/// Snapshot the live config into `backups/` before a destructive edit (PK apply).
///
/// Returns the written path so the UI can name the backup in its log line.
#[tauri::command]
async fn backup_config_snapshot(
    state: State<'_, SharedConfig>,
    reason: String,
    stamp: Option<String>,
) -> Result<String, String> {
    let json = live_config_json_for_backup(&state).await?;
    // The frontend sends its local time; fall back to the UTC stamp if it is malformed.
    let stamp = stamp
        .filter(|s| config::is_backup_stamp(s))
        .unwrap_or_else(config::backup_timestamp_now);
    let path = config::write_config_backup(
        &config::app_data_dir(),
        &config::backup_account_prefix(None),
        &stamp,
        &reason,
        &json,
    )?;
    Ok(path.display().to_string())
}

/// The live config as backup text. Refused while the file could not be loaded:
/// memory then holds defaults, and backing them up would rotate real copies out.
async fn live_config_json_for_backup(state: &State<'_, SharedConfig>) -> Result<String, String> {
    if ConfigManager::new().load_failed() {
        return Err(config::LOAD_FAILED_SAVE_REFUSED.to_string());
    }
    let cfg = state.read().await;
    serde_json::to_string_pretty(&*cfg).map_err(|e| e.to_string())
}

/// Daily snapshot into `backups/`, at most one per ~day; the page calls it on
/// start and every few hours. Returns the written path, or `None` if not due.
#[tauri::command]
async fn daily_config_backup(
    state: State<'_, SharedConfig>,
    stamp: Option<String>,
) -> Result<Option<String>, String> {
    // Same refusal as the other backups: memory holds defaults after a failed load.
    if ConfigManager::new().load_failed() {
        return Err(config::LOAD_FAILED_SAVE_REFUSED.to_string());
    }
    let stamp = stamp
        .filter(|s| config::is_backup_stamp(s))
        .unwrap_or_else(config::backup_timestamp_now);
    let cfg = state.read().await;
    let written = config::write_daily_backup_for(
        &config::app_data_dir(),
        &stamp,
        &cfg,
        std::time::Duration::from_secs(20 * 3600),
    )?;
    Ok(written.map(|p| p.display().to_string()))
}

#[tauri::command]
async fn get_champ_select_ui_state(
    tracker: State<'_, SharedTracker>,
) -> Result<ChampSelectUiState, String> {
    let tr = tracker.lock().await;
    Ok(champ_select_ui_state(&tr))
}

/// Friend groups and friends for the auto-accept invite picker.
#[tauri::command]
async fn get_friend_directory(state: State<'_, SharedLcu>) -> Result<serde_json::Value, String> {
    let friends = state
        .fetch_friends()
        .await
        .ok_or_else(|| "LoL 用戶端未連線".to_string())?;
    let groups = state
        .fetch_friend_groups()
        .await
        .unwrap_or_else(|| serde_json::Value::Array(Vec::new()));
    Ok(invites::friend_directory(&friends, &groups))
}

/// Manually switch our summoner spells (D = `spell1_id`, F = `spell2_id`).
#[tauri::command]
async fn apply_summoner_spells(
    app: tauri::AppHandle,
    state: State<'_, SharedLcu>,
    tracker: State<'_, SharedTracker>,
    spell1_id: i32,
    spell2_id: i32,
    label: String,
) -> Result<(), String> {
    {
        let mut tr = tracker.lock().await;
        tr.last_applied_spells = Some((tr.my_champ_id, spell1_id, spell2_id));
        tr.record_bot_spells((spell1_id, spell2_id));
        // Lock in this choice so any in-flight WebSocket event never reverts it.
        tr.manual_spell_override = true;
    }
    state.set_summoner_spells(spell1_id, spell2_id).await?;
    let _ = app.emit(
        "lcu-log",
        serde_json::json!({
            "kind": "act",
            "title": "已切換召喚師技能",
            "reason": label,
        }),
    );
    Ok(())
}

#[tauri::command]
async fn accept_trade_request(state: State<'_, SharedLcu>, trade_id: i64) -> Result<(), String> {
    state.accept_trade(trade_id).await
}

#[tauri::command]
async fn decline_trade_request(state: State<'_, SharedLcu>, trade_id: i64) -> Result<(), String> {
    state.decline_trade(trade_id).await
}

/// Chat text rules shared by `send_trade_chat` and its test.
fn validate_trade_chat_text(text: &str) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err("訊息不可為空".to_string());
    }
    if text.chars().count() > 200 {
        return Err("訊息不可超過 200 字".to_string());
    }
    Ok(())
}

/// Send the suggested champion card the player clicked on.
///
/// A click is a manual pick: it takes the manual hold, so an automatic bench
/// swap never replaces the champion the player just chose.
#[tauri::command]
async fn pick_champion_card(
    app: tauri::AppHandle,
    state: State<'_, SharedLcu>,
    tracker: State<'_, SharedTracker>,
    action_id: i64,
    champion_id: i32,
) -> Result<(), String> {
    if action_id < 0 {
        return Err("無效的選卡動作 ID".to_string());
    }
    if champion_id <= 0 {
        return Err("無效的英雄 ID".to_string());
    }
    let previous_hold = tracker.lock().await.begin_manual_card_pick(champion_id);
    let result = state.select_champion_card(action_id, champion_id).await;
    let mut tr = tracker.lock().await;
    if result.is_err() && tr.manual_bench_hold == Some(champion_id) {
        tr.manual_bench_hold = previous_hold;
    }
    if result.is_ok() {
        for target in ["card", "bench"] {
            emit_lcu_assist(
                &app,
                &mut tr,
                serde_json::json!({ "kind": "clear", "target": target }),
            );
        }
    }
    emit_champ_select_state(&app, &tr);
    result
}

/// Send the suggested champ select chat message the player clicked on.
#[tauri::command]
async fn send_trade_chat(
    app: tauri::AppHandle,
    state: State<'_, SharedLcu>,
    tracker: State<'_, SharedTracker>,
    chat_id: String,
    text: String,
) -> Result<(), String> {
    if chat_id.trim().is_empty() {
        return Err("無效的聊天室 ID".to_string());
    }
    validate_trade_chat_text(&text)?;
    state.send_chat_message(&chat_id, &text).await?;
    clear_chat_suggestion(&app, &tracker).await;
    Ok(())
}

/// The player skipped the suggested chat message: do not offer it again.
#[tauri::command]
async fn skip_trade_chat(
    app: tauri::AppHandle,
    tracker: State<'_, SharedTracker>,
) -> Result<(), String> {
    clear_chat_suggestion(&app, &tracker).await;
    Ok(())
}

async fn clear_chat_suggestion(app: &tauri::AppHandle, tracker: &SharedTracker) {
    let mut tr = tracker.lock().await;
    emit_lcu_assist(
        app,
        &mut tr,
        serde_json::json!({ "kind": "clear", "target": "chat" }),
    );
}

#[tauri::command]
async fn dev_start_custom_test(state: State<'_, SharedLcu>) -> Result<(), String> {
    state.start_custom_test_session().await
}

#[tauri::command]
async fn dev_quit_champ_select(state: State<'_, SharedLcu>) -> Result<(), String> {
    state.quit_custom_champ_select().await
}

#[tauri::command]
fn minimize_window(window: tauri::Window) -> Result<(), String> {
    // Minimizing retreats to the system tray and destroys the webview to free WebView2 RAM.
    window.destroy().map_err(|e| e.to_string())
}

/// Zoom the webview to `scale` (clamped like `AppConfig::sanitize`) and report the
/// scale that was actually applied, so the slider can snap to it.
#[tauri::command]
fn set_ui_scale(window: tauri::WebviewWindow, scale: f64) -> Result<f64, String> {
    let scale = config::clamp_ui_scale(scale);
    window.set_zoom(scale).map_err(|e| e.to_string())?;
    Ok(scale)
}

/// Maximize the window, or restore it when it is already maximized. Returns the
/// new maximized state.
#[tauri::command]
fn toggle_maximize_window(window: tauri::Window) -> Result<bool, String> {
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    if maximized {
        window.unmaximize().map_err(|e| e.to_string())?;
    } else {
        window.maximize().map_err(|e| e.to_string())?;
    }
    Ok(!maximized)
}

/// `exec-log.jsonl` rolls over to `exec-log.1.jsonl` past this size (one old file kept).
const EXEC_LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;

static EXEC_LOG_SEQUENCE: std::sync::Mutex<u64> = std::sync::Mutex::new(0);

/// Append one line to `path`, first rotating it to `<stem>.1.jsonl` once it
/// exceeds `max_bytes`, so the log never grows without bound.
fn append_line_rotating(path: &std::path::Path, line: &str, max_bytes: u64) -> std::io::Result<u64> {
    use std::io::Write;
    let mut sequence = EXEC_LOG_SEQUENCE.lock().unwrap_or_else(|e| e.into_inner());
    if std::fs::metadata(path).is_ok_and(|m| m.len() >= max_bytes) {
        let rotated = path.with_extension("1.jsonl");
        let _ = std::fs::remove_file(&rotated);
        std::fs::rename(path, &rotated)?;
    }
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    f.write_all(format!("{line}\n").as_bytes())?;
    *sequence += 1;
    Ok(*sequence)
}

/// Local wall-clock date (`YYYY-MM-DD`) and time (`HH:MM:SS`).
#[cfg(target_os = "windows")]
fn local_date_time() -> (String, String) {
    #[repr(C)]
    #[derive(Default)]
    struct SystemTime {
        year: u16,
        month: u16,
        day_of_week: u16,
        day: u16,
        hour: u16,
        minute: u16,
        second: u16,
        milliseconds: u16,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetLocalTime(out: *mut SystemTime);
    }
    let mut t = SystemTime::default();
    unsafe { GetLocalTime(&mut t) };
    (
        format!("{:04}-{:02}-{:02}", t.year, t.month, t.day),
        format!("{:02}:{:02}:{:02}", t.hour, t.minute, t.second),
    )
}

/// The app only ships for Windows; other builds log without a timestamp.
#[cfg(not(target_os = "windows"))]
fn local_date_time() -> (String, String) {
    (String::new(), String::new())
}

fn exec_log_path() -> std::path::PathBuf {
    config::app_data_dir().join("exec-log.jsonl")
}

fn write_exec_log(path: &std::path::Path, date: &str, time: &str, kind: &str, title: &str, reason: &str) -> std::io::Result<u64> {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let row = match_history::LogLine {
        date: date.to_owned(),
        time: time.to_owned(),
        kind: kind.to_owned(),
        title: title.to_owned(),
        reason: reason.to_owned(),
    };
    let sequence = append_line_rotating(path, &serde_json::to_string(&row)?, EXEC_LOG_MAX_BYTES);
    if let Ok(mut matches) = MATCHES.lock() {
        matches.record_log(row);
    }
    sequence
}

/// The game being collected for the match history page.
static MATCHES: std::sync::LazyLock<std::sync::Mutex<match_history::MatchCollector>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(match_history::MatchCollector::new()));
/// Serialises `match-history.jsonl` writes (a new record vs. a result backfill).
static MATCH_FILE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn match_history_path() -> std::path::PathBuf {
    config::app_data_dir().join("match-history.jsonl")
}

/// What a gameflow phase does to the match-history record.
#[derive(Debug, PartialEq)]
enum MatchStep {
    /// Champ select began: open a record (closing any stale one).
    Open,
    /// The game is loading or running.
    Started,
    /// Still the same game (post-game screens).
    Keep,
    /// Back to lobby, queue or stats screen: close the record.
    Close,
}

fn match_step(phase: &str) -> MatchStep {
    match phase {
        "ChampSelect" => MatchStep::Open,
        "GameStart" | "InProgress" | "Reconnect" => MatchStep::Started,
        "WaitingForStats" | "PreEndOfGame" => MatchStep::Keep,
        _ => MatchStep::Close,
    }
}

/// The last gameflow phase the phase handler ran for; `None` before the first
/// one and after the client goes away.
static LAST_PHASE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn set_last_phase(phase: Option<&str>) {
    if let Ok(mut last) = LAST_PHASE.lock() {
        *last = phase.map(str::to_owned);
    }
}

fn last_phase() -> Option<String> {
    LAST_PHASE.lock().ok().and_then(|last| last.clone())
}

/// What to do when the event stream comes back (`resync`) and the client is in
/// phase `now`, given the `last` phase the handler ran for.
#[derive(Debug, PartialEq)]
struct ResyncPlan {
    /// The game started and ended during the drop: mark the open record played
    /// (with its game id) before the post-game phase closes it.
    mark_started: bool,
    /// Run the normal phase handler for `now`; false when it already ran for
    /// it, so nothing (honor, play-again, the record) happens twice.
    replay_phase: bool,
}

fn resync_plan(last: Option<&str>, now: &str) -> ResyncPlan {
    let replay_phase = last != Some(now);
    let missed_game = last.is_some_and(|l| match_step(l) == MatchStep::Open)
        && matches!(now, "WaitingForStats" | "PreEndOfGame" | "EndOfGame");
    ResyncPlan {
        mark_started: replay_phase && missed_game,
        replay_phase,
    }
}

/// `gameData.gameId` of a gameflow session; `None` when missing or 0.
fn session_game_id(session: &serde_json::Value) -> Option<i64> {
    session
        .pointer("/gameData/gameId")
        .and_then(|v| v.as_i64())
        .filter(|id| *id > 0)
}

/// The own champion in a gameflow session, matched by puuid; 0 when not found.
fn session_own_champion(session: &serde_json::Value, own_puuid: &str) -> u32 {
    if own_puuid.is_empty() {
        return 0;
    }
    ["playerChampionSelections", "teamOne", "teamTwo"]
        .iter()
        .filter_map(|list| session.get("gameData")?.get(list)?.as_array())
        .flatten()
        .filter(|p| p.get("puuid").and_then(|v| v.as_str()) == Some(own_puuid))
        .filter_map(|p| u32::try_from(p.get("championId")?.as_i64()?).ok())
        .find(|id| *id > 0)
        .unwrap_or(0)
}

async fn own_puuid(lcu: &SharedLcu) -> Option<String> {
    let summoner = lcu.fetch_current_summoner().await?;
    Some(summoner.get("puuid")?.as_str()?.to_owned())
}

/// After the event stream comes back, queues the phase the client is in `now`
/// (and its champ select session) for the normal handlers when `last`, the phase
/// handled before the drop, differs. True when something was queued.
async fn resync_replay(
    app: &tauri::AppHandle,
    lcu: &SharedLcu,
    tracker: &SharedTracker,
    last: Option<&str>,
    now: &str,
) -> bool {
    let plan = resync_plan(last, now);
    if !plan.replay_phase {
        return false;
    }
    if plan.mark_started {
        // The record is still open from champ select; the session still names
        // the game, so it gets its id before the post-game phase closes it.
        track_match_phase(app, lcu, tracker, "InProgress").await;
    }
    lcu.inject_event(lcu::LcuEvent {
        uri: "/lol-gameflow/v1/gameflow-phase".to_string(),
        event_type: "Update".to_string(),
        data: serde_json::Value::String(now.to_string()),
    });
    if now == "ChampSelect"
        && let Ok(session) = lcu.fetch_champ_select_session().await
    {
        lcu.inject_event(lcu::LcuEvent {
            uri: "/lol-champ-select/v1/session".to_string(),
            event_type: "Update".to_string(),
            data: session,
        });
    }
    let _ = app.emit(
        "lcu-log",
        serde_json::json!({
            "kind": "sys",
            "title": "補處理斷線期間的階段",
            "reason": format!("上次處理到 {}，現在 {now}", last.unwrap_or("（無）")),
        }),
    );
    true
}

async fn active_ranking_save_name(app: &tauri::AppHandle) -> Option<String> {
    let config = app.try_state::<SharedConfig>()?;
    config.read().await.active_ranking_save_name()
}

/// Opens, advances and closes the match-history record on each gameflow phase.
/// Runs before the champ select tracker is reset, so the pick is still known.
async fn track_match_phase(app: &tauri::AppHandle, lcu: &SharedLcu, tracker: &SharedTracker, phase: &str) {
    let open = MATCHES.lock().map(|m| m.is_open()).unwrap_or(false);
    let step = match_step(phase);
    if open {
        // Only when no session event reached the record: the tracker stops
        // following the pick once the master switch is off.
        let champ = tracker.lock().await.my_champ_id;
        if let Ok(mut m) = MATCHES.lock()
            && m.current().is_some_and(|r| r.champion_id.is_none())
        {
            m.set_champion(i64::from(champ));
        }
    }
    let finished = match step {
        MatchStep::Open => {
            let queue_id = lcu.fetch_current_queue_id().await;
            if !(is_aram_queue(queue_id) || is_mayhem_queue(queue_id)) {
                MATCHES.lock().ok().and_then(|mut m| m.finish())
            } else {
                let (date, time) = local_date_time();
                let puuid = own_puuid(lcu).await;
                let save = active_ranking_save_name(app).await;
                MATCHES.lock().ok().and_then(|mut m| {
                    let previous = m.start(&date, &time, queue_id);
                    m.set_puuid(puuid);
                    m.set_ranking_save(save);
                    previous
                })
            }
        }
        MatchStep::Started => {
            let session = lcu.fetch_gameflow_session().await;
            let game_id = session.as_ref().and_then(session_game_id);
            if !open {
                let queue = lcu::resolve_queue_id_from_session_or_lobby(session.as_ref(), None);
                if !(is_aram_queue(queue) || is_mayhem_queue(queue)) { return; }
                let puuid = own_puuid(lcu).await;
                let save = active_ranking_save_name(app).await;
                let champ = match (&session, &puuid) {
                    (Some(session), Some(puuid)) => session_own_champion(session, puuid),
                    _ => 0,
                };
                if let Ok(mut m) = MATCHES.lock() {
                    let (date, time) = local_date_time();
                    m.start(&date, &time, queue);
                    m.set_puuid(puuid);
                    m.set_ranking_save(save);
                    m.set_champion(i64::from(champ));
                }
            }
            if let Ok(mut m) = MATCHES.lock() {
                m.mark_game_started(game_id);
            }
            None
        }
        MatchStep::Close => {
            // Last chance for the game id: without it the result is never filled.
            if MATCHES.lock().is_ok_and(|m| m.missing_game_id()) {
                let game_id = lcu.fetch_gameflow_session().await.as_ref().and_then(session_game_id);
                if let Ok(mut m) = MATCHES.lock() {
                    m.mark_game_started(game_id);
                }
            }
            MATCHES.lock().ok().and_then(|mut m| m.finish())
        }
        _ => None,
    };
    if let Some(record) = finished {
        save_match_record(app, lcu, record);
    }
}

/// Keeps the game being played when the app quits in the middle of it.
fn save_open_match() {
    // File first: a backfill logs (which locks MATCHES) while it holds the file.
    let _guard = MATCH_FILE.lock();
    let mut matches = MATCHES.lock().unwrap_or_else(|e| e.into_inner());
    let _ = match_history::save_open_record(&mut matches, &match_history_path(), match_history::KEEP_RECORDS);
}

/// Appends a finished record and, while the client has not filled its result
/// and per-game detail yet (its match history lags the end of the game),
/// retries the backfill.
fn save_match_record(app: &tauri::AppHandle, lcu: &SharedLcu, record: match_history::MatchRecord) {
    let path = match_history_path();
    {
        let _guard = MATCH_FILE.lock();
        let _ = match_history::append_record(&path, &record, match_history::KEEP_RECORDS);
    }
    let _ = app.emit("match-history-updated", ());
    if !match_history::needs_detail(&record) {
        return;
    }
    let (app, lcu) = (app.clone(), Arc::clone(lcu));
    SAVE_BACKFILL_PENDING.store(true, std::sync::atomic::Ordering::SeqCst);
    spawn(async move {
        for wait_secs in [10, 60, 180] {
            tokio::time::sleep(std::time::Duration::from_secs(wait_secs)).await;
            if backfill_match_results(&app, &lcu).await {
                let _ = app.emit("match-history-updated", ());
            }
            let resolved = !match_history::read_records(&path)
                .iter()
                .any(|r| r.game_id == record.game_id && match_history::needs_detail(r));
            if resolved {
                break;
            }
        }
        SAVE_BACKFILL_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
    });
}

/// Fills unknown results and missing per-game details from the client's recent
/// match history, and tags pre-0.5 records with the logged-in account when it
/// played them; true when the file changed.
///
/// Games the client still lists are fetched every time. Games of this account
/// that left the list still missing data are asked for by id once per run
/// (older ids answered on every page open would only repeat the same 404s).
/// An unknown game the client answers 404 for, or one without a game id, can
/// never be filled ([`match_history::is_unfillable`]): it is removed after the
/// whole file is copied to `backups/`, with one log line.
async fn backfill_match_results(app: &tauri::AppHandle, lcu: &SharedLcu) -> bool {
    let path = match_history_path();
    let records = match_history::read_records(&path);
    let mut wanted: Vec<i64> = records
        .iter()
        .filter(|record| match_history::needs_detail(record) && !backfill_gave_up(record.game_id))
        .filter_map(|record| record.game_id)
        .collect();
    if !records.iter().any(wants_backfill) {
        return false;
    }
    let Some(list) = lcu.fetch_match_history().await else {
        return false;
    };
    let listed = match_history::listed_game_ids(&list);
    let summoner = lcu.fetch_current_summoner().await;
    let current_puuid = summoner
        .as_ref()
        .and_then(|s| Some(s.get("puuid")?.as_str()?.to_string()))
        .unwrap_or_default();
    let current_name = summoner.as_ref().map(match_history::identity_name).unwrap_or_default();
    if let Ok(mut gave_up) = BACKFILL_GAVE_UP.lock() {
        gave_up.extend(match_history::games_to_give_up(&records, &listed, &current_puuid));
    }
    wanted.retain(|game_id| listed.contains(game_id));
    wanted.sort_unstable();
    let mut games = Vec::with_capacity(wanted.len());
    for game_id in wanted {
        if let Some(game) = lcu.fetch_game(game_id).await {
            games.push((game_id, game));
        }
    }
    let direct: Vec<i64> = {
        let mut tried = DIRECT_LOOKUP_TRIED.lock().unwrap_or_else(|e| e.into_inner());
        match_history::direct_lookup_ids(&records, &listed, &current_puuid)
            .into_iter()
            .filter(|id| tried.insert(*id))
            .collect()
    };
    let mut not_found = std::collections::HashSet::new();
    let (mut found, mut failed) = (0usize, Vec::new());
    for &game_id in &direct {
        match lcu.lookup_game(game_id).await {
            match_history::GameLookup::Found(game) => {
                found += 1;
                games.push((game_id, game));
            }
            match_history::GameLookup::NotFound => {
                not_found.insert(game_id);
            }
            match_history::GameLookup::Failed(why) => failed.push(format!("{game_id}：{why}")),
        }
    }
    if !direct.is_empty() {
        let mut reason = format!(
            "{} 場已不在用戶端最近 20 場：查回 {found} 場、用戶端查無 {} 場、查詢失敗 {} 場",
            direct.len(),
            not_found.len(),
            failed.len()
        );
        if !failed.is_empty() {
            reason.push_str(&format!("（{}）", failed.join("；")));
        }
        let kind = if failed.is_empty() { "sys" } else { "err" };
        let _ = app.emit("lcu-log", serde_json::json!({ "kind": kind, "title": "用 gameId 補對戰紀錄", "reason": reason }));
    }
    let details = if games.is_empty() {
        Vec::new()
    } else {
        let (mut augment_ids, mut item_ids) = (Vec::new(), Vec::new());
        for (_, game) in &games {
            let (augments, items) = match_history::picked_ids(game);
            augment_ids.extend(augments);
            item_ids.extend(items);
        }
        let data = game_data::ensure(lcu, &augment_ids, &item_ids).await;
        let augments = game_data::augment_table(&data);
        games
            .iter()
            .filter_map(|(game_id, game)| {
                // "Me" is the account that played the game, not whoever is
                // logged in now; records from before 0.5 have no puuid.
                let owner = match_history::record_puuid(&records, *game_id).unwrap_or(&current_puuid);
                match_history::parse_game_detail(game, owner, &augments)
                    .map(|detail| (*game_id, detail))
            })
            .collect::<Vec<_>>()
    };
    // Re-read under the lock: a record may have been appended while fetching.
    let _guard = MATCH_FILE.lock();
    let mut records = match_history::read_records(&path);
    let resolved = match_history::apply_match_history(&mut records, &list);
    let detailed = match_history::apply_details(&mut records, details);
    // Records from before 0.5 get the account that played them, once known.
    let claimed = match_history::claim_records(&mut records, &listed, &current_puuid, &current_name);
    let pruned = prune_unfillable_records(app, &path, &mut records, &listed, &current_puuid, &not_found);
    if !(resolved || detailed || claimed || pruned) {
        return false;
    }
    match_history::write_records(&path, &records, match_history::KEEP_RECORDS).is_ok()
}

/// Games already asked for by id this run ([`match_history::direct_lookup_ids`]).
static DIRECT_LOOKUP_TRIED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<i64>>> =
    std::sync::LazyLock::new(Default::default);

/// Drops records whose result and detail can never be filled: played games
/// with no game id, or games of this account that left its match list and that
/// the client answered 404 for by id. Backs the file up first and keeps
/// everything when that fails. True when records were dropped.
fn prune_unfillable_records(
    app: &tauri::AppHandle,
    path: &std::path::Path,
    records: &mut Vec<match_history::MatchRecord>,
    listed: &std::collections::HashSet<i64>,
    current_puuid: &str,
    not_found: &std::collections::HashSet<i64>,
) -> bool {
    if !records.iter().any(|r| match_history::is_unfillable(r, listed, current_puuid, not_found)) {
        return false;
    }
    let backups = config::app_data_dir().join("backups");
    let stamp = config::backup_timestamp_now();
    let (kind, title, reason, pruned) =
        match match_history::backup_records_file(path, &backups, &stamp, "before-prune") {
            Ok(copy) => {
                let gone = match_history::take_unfillable(records, listed, current_puuid, not_found);
                let games = gone
                    .iter()
                    .map(|r| format!("{} {}", r.date, r.time))
                    .collect::<Vec<_>>()
                    .join("、");
                let file = copy.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                let reason = format!("清掉 {} 筆（{games}）；原檔備份在 backups\\{file}", gone.len());
                ("sys", "清除補不到資料的對戰紀錄", reason, true)
            }
            Err(e) => ("err", "沒有清除補不到資料的對戰紀錄", format!("備份紀錄檔失敗：{e}"), false),
        };
    let _ = app.emit("lcu-log", serde_json::json!({ "kind": kind, "title": title, "reason": reason }));
    pruned
}

/// Set while a page-open backfill runs, so reopening the page does not stack them.
static BACKFILL_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Set while `save_match_record` retries the backfill for the game that just
/// ended: a page reload then must not send the same LCU requests again (the
/// reload fires right at EndOfGame, while the client heads back to the lobby).
static SAVE_BACKFILL_PENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Games the client no longer lists ([`match_history::left_match_list`]): their
/// result and detail can never be filled, so they stop triggering backfills.
/// In memory only: a restart tries each of them once more.
static BACKFILL_GAVE_UP: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<i64>>> =
    std::sync::LazyLock::new(Default::default);

fn backfill_gave_up(game_id: Option<i64>) -> bool {
    game_id.is_some_and(|id| BACKFILL_GAVE_UP.lock().is_ok_and(|set| set.contains(&id)))
}

/// Whether a record still waits for something the client's match history can give.
fn wants_backfill(record: &match_history::MatchRecord) -> bool {
    match_history::needs_owner(record)
        || ((match_history::needs_detail(record)
            || (record.result == match_history::MatchResult::Unknown && record.game_id.is_some()))
            && !backfill_gave_up(record.game_id))
}

/// Recorded games, oldest first, straight from the file. Results and per-game
/// details the client now knows are filled in the background (each LCU request
/// can take up to 5 s), followed by `match-history-updated` when anything changed.
#[tauri::command]
async fn get_match_history(
    app: tauri::AppHandle,
    lcu: State<'_, SharedLcu>,
) -> Result<Vec<match_history::MatchRecord>, String> {
    let records = match_history::read_records(&match_history_path());
    spawn_backfill_if_wanted(&app, &lcu, &records);
    Ok(records)
}

/// Runs one background backfill when `records` still wait for the client's
/// match history and no other backfill is running or queued.
fn spawn_backfill_if_wanted(app: &tauri::AppHandle, lcu: &SharedLcu, records: &[match_history::MatchRecord]) {
    if records.iter().any(wants_backfill)
        && !SAVE_BACKFILL_PENDING.load(std::sync::atomic::Ordering::SeqCst)
        && BACKFILL_RUNNING
            .compare_exchange(false, true, std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::SeqCst)
            .is_ok()
    {
        let (app, lcu) = (app.clone(), Arc::clone(lcu));
        spawn(async move {
            let changed = backfill_match_results(&app, &lcu).await;
            BACKFILL_RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
            if changed {
                let _ = app.emit("match-history-updated", ());
            }
        });
    }
}

/// How long after a client appears the match history is backfilled: its
/// match-history service answers only once the client has finished loading.
const CONNECT_BACKFILL_DELAY: std::time::Duration = std::time::Duration::from_secs(30);

/// A client just appeared (app start, or the client came back): fill what the
/// last session could not. Before 0.7.2 the only retries ran 10/60/180 s after
/// a game, so closing the client or the app right after it left the result
/// unknown for good once 20 more games pushed it out of the client's list.
fn backfill_after_connect(app: &tauri::AppHandle, lcu: &SharedLcu) {
    let (app, lcu) = (app.clone(), Arc::clone(lcu));
    spawn(async move {
        tokio::time::sleep(CONNECT_BACKFILL_DELAY).await;
        let records = {
            let _guard = MATCH_FILE.lock();
            match_history::read_records(&match_history_path())
        };
        spawn_backfill_if_wanted(&app, &lcu, &records);
    });
}

#[tauri::command]
fn get_match_item_names() -> std::collections::HashMap<i64, String> {
    game_data::load_from(&game_data::data_path())
        .items
        .into_iter()
        .filter_map(|(id, item)| (!item.name.is_empty()).then_some((id, item.name)))
        .collect()
}

/// Names for the overview's in-game reference; ids the client does not know are left out.
#[derive(serde::Serialize, Debug, PartialEq)]
struct GuideNames {
    augments: std::collections::HashMap<i64, String>,
    items: std::collections::HashMap<i64, String>,
}

fn guide_names(data: &game_data::GameData, augment_ids: &[i64], item_ids: &[i64]) -> GuideNames {
    let known = |id: &i64, name: Option<&String>| name.filter(|n| !n.is_empty()).map(|n| (*id, n.clone()));
    GuideNames {
        augments: augment_ids
            .iter()
            .filter_map(|id| known(id, data.augments.get(id).map(|a| &a.name)))
            .collect(),
        items: item_ids
            .iter()
            .filter_map(|id| known(id, data.items.get(id).map(|i| &i.name)))
            .collect(),
    }
}

/// Read-only: names from `game-data.json`, re-read from the client's own tables
/// when an id is new. The client's language decides the language.
#[tauri::command]
async fn get_guide_names(
    lcu: State<'_, SharedLcu>,
    augment_ids: Vec<i64>,
    item_ids: Vec<i64>,
) -> Result<GuideNames, String> {
    let data = game_data::ensure(&lcu, &augment_ids, &item_ids).await;
    Ok(guide_names(&data, &augment_ids, &item_ids))
}

/// Where the in-game reference data comes from. Fixed here, so the page cannot
/// ask the backend to open anything else.
const GUIDE_SOURCE_URL: &str = "https://arammeta.com/?ref=arampilot";

/// Open the data source in the default browser. `explorer` is not used here: it
/// may open a folder instead when the URL has a query string.
#[tauri::command]
fn open_guide_source() -> Result<(), String> {
    std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", GUIDE_SOURCE_URL])
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("無法開啟瀏覽器：{e}"))
}

/// One player action at a time: a second click waits, and its own checks then
/// see what the first one did.
static SOCIAL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// `(game id, puuid)` reported since the app started. The client's own list is
/// checked too, but its ids are undocumented.
static REPORTED: std::sync::Mutex<Vec<(i64, String)>> = std::sync::Mutex::new(Vec::new());

/// Log that an action was tried and how the client answered; never who it was about.
fn log_social(app: &tauri::AppHandle, action: &str, result: &social::SocialResult) {
    let (kind, title) = match result {
        r if r.already_done => ("skip", format!("{action}：先前已完成，沒有再送")),
        r if r.ok => ("act", format!("{action}：已送出")),
        _ => ("err", format!("{action}：失敗")),
    };
    let reason = match (result.status, result.code.as_str()) {
        (0, code) => code.to_string(),
        (status, "") => format!("HTTP {status}"),
        (status, code) => format!("HTTP {status}，{code}"),
    };
    let _ = app.emit("lcu-log", serde_json::json!({ "kind": kind, "title": title, "reason": reason }));
}

#[tauri::command]
async fn send_friend_request(
    app: tauri::AppHandle,
    lcu: State<'_, SharedLcu>,
    player: social::PlayerRef,
) -> Result<social::SocialResult, String> {
    let _one = SOCIAL_LOCK.lock().await;
    let result = social::send_friend_request(lcu.as_ref(), &player).await;
    log_social(&app, "加好友", &result);
    Ok(result)
}

#[tauri::command]
async fn invite_to_lobby(
    app: tauri::AppHandle,
    lcu: State<'_, SharedLcu>,
    player: social::PlayerRef,
) -> Result<social::SocialResult, String> {
    let _one = SOCIAL_LOCK.lock().await;
    let result = social::invite_to_lobby(lcu.as_ref(), &player).await;
    log_social(&app, "邀請進組隊房", &result);
    Ok(result)
}

#[tauri::command]
async fn block_player(
    app: tauri::AppHandle,
    lcu: State<'_, SharedLcu>,
    player: social::PlayerRef,
) -> Result<social::SocialResult, String> {
    let _one = SOCIAL_LOCK.lock().await;
    let result = social::block_player(lcu.as_ref(), &player).await;
    log_social(&app, "封鎖玩家", &result);
    Ok(result)
}

/// Read-only: ids already reported in this game.
#[tauri::command]
async fn get_reported_players(
    lcu: State<'_, SharedLcu>,
    game_id: i64,
) -> Result<Vec<String>, social::SocialResult> {
    let mut players = social::reported_players(lcu.as_ref(), game_id).await?;
    if let Ok(sent) = REPORTED.lock() {
        players.extend(sent.iter().filter(|(game, _)| *game == game_id).map(|(_, puuid)| puuid.clone()));
    }
    Ok(players)
}

#[tauri::command]
async fn report_match_player(
    app: tauri::AppHandle,
    lcu: State<'_, SharedLcu>,
    game_id: i64,
    offender_puuid: String,
    categories: Vec<String>,
    comment: String,
) -> Result<social::SocialResult, String> {
    let _one = SOCIAL_LOCK.lock().await;
    let key = (game_id, offender_puuid);
    let result = if REPORTED.lock().is_ok_and(|sent| sent.contains(&key)) {
        social::SocialResult::already("本場已檢舉過此玩家")
    } else {
        social::report_match_player(lcu.as_ref(), game_id, &key.1, &categories, &comment).await
    };
    if result.ok && !result.already_done && let Ok(mut sent) = REPORTED.lock() {
        sent.push(key);
    }
    log_social(&app, "檢舉玩家", &result);
    Ok(result)
}

/// Connection state for the settings page's 連線狀態 card.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionHealthView {
    #[serde(flatten)]
    health: health::HealthSnapshot,
    /// `127.0.0.1:2999` answered (only while a game runs).
    live_game_reachable: bool,
    phase: Option<String>,
    app_version: String,
}

async fn connection_health_view(
    app: &tauri::AppHandle,
    lcu: &SharedLcu,
    poller: &LiveGamePoller,
) -> ConnectionHealthView {
    let health = lcu.health_snapshot();
    let phase = if health.connected { lcu.fetch_gameflow_phase().await } else { None };
    let live_game_reachable = tokio::time::timeout(
        std::time::Duration::from_millis(1500),
        poller.fetch_gamestats(),
    )
    .await
    .is_ok_and(|r| r.is_ok());
    ConnectionHealthView {
        health,
        live_game_reachable,
        phase,
        app_version: app.package_info().version.to_string(),
    }
}

#[tauri::command]
async fn get_connection_health(
    app: tauri::AppHandle,
    lcu: State<'_, SharedLcu>,
    poller: State<'_, Arc<LiveGamePoller>>,
) -> Result<ConnectionHealthView, String> {
    Ok(connection_health_view(&app, &lcu, &poller).await)
}

/// Folders the settings page may open; nothing else can be passed in.
fn data_folder(kind: &str) -> Option<std::path::PathBuf> {
    let root = config::app_data_dir();
    match kind {
        "data" => Some(root),
        "backups" => Some(root.join("backups")),
        "diagnostics" => Some(root.join("diagnostics")),
        _ => None,
    }
}

fn open_in_explorer(path: &std::path::Path) -> Result<(), String> {
    std::process::Command::new("explorer")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("無法開啟資料夾：{e}"))
}

#[tauri::command]
fn open_data_folder(kind: String) -> Result<String, String> {
    let path = data_folder(&kind).ok_or_else(|| format!("不支援的資料夾：{kind}"))?;
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    open_in_explorer(&path)?;
    Ok(path.display().to_string())
}

#[tauri::command]
fn get_data_folder() -> String {
    config::app_data_dir().display().to_string()
}

#[tauri::command]
fn list_config_backups() -> Vec<config::BackupInfo> {
    config::list_config_backups(&config::app_data_dir())
}

/// Replace the live config with a snapshot from `backups/`. The current config
/// is backed up first (`before-restore`), so a restore can itself be undone.
/// Returns the name of that safety backup.
#[tauri::command]
async fn restore_config_backup(
    app: tauri::AppHandle,
    state: State<'_, SharedConfig>,
    name: String,
    stamp: Option<String>,
) -> Result<String, String> {
    let dir = config::app_data_dir();
    let restored = config::read_config_backup(&dir, &name)?;
    let manager = ConfigManager::new();
    let mut live = state.write().await;
    if manager.load_failed() {
        return Err(config::LOAD_FAILED_SAVE_REFUSED.to_string());
    }
    let current = serde_json::to_string_pretty(&*live).map_err(|e| e.to_string())?;
    let stamp = stamp
        .filter(|s| config::is_backup_stamp(s))
        .unwrap_or_else(config::backup_timestamp_now);
    let safety = config::write_config_backup(
        &dir,
        &config::backup_account_prefix(None),
        &stamp,
        "before-restore",
        &current,
    )?;
    let auto_start_changed = live.auto_start != restored.auto_start;
    manager.save(&restored).map_err(|e| e.to_string())?;
    let before = std::mem::replace(&mut *live, restored.clone());
    if auto_start_changed {
        config::sync_windows_auto_start(restored.auto_start, true);
    }
    drop(live);
    apply_reminder_change(
        &before,
        &restored,
        app.state::<SharedLcu>().inner(),
        app.state::<Arc<LiveGamePoller>>().inner(),
        state.inner(),
    );
    sync_tray_checks(&app, &restored);
    let _ = app.emit("config-updated", &restored);
    let safety_name = safety
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let _ = app.emit(
        "lcu-log",
        serde_json::json!({
            "kind": "act",
            "title": "已還原設定備份",
            "reason": format!("{name}（還原前的設定已另存 {safety_name}）"),
        }),
    );
    Ok(safety_name)
}

/// Lines of `exec-log.jsonl` put into a diagnostics folder.
const DIAG_LOG_LINES: usize = 2000;

/// Whether a collected value is specific enough to redact: short words and
/// bare small numbers would also wipe times, champion ids and log text.
fn is_redactable(value: &str) -> bool {
    let v = value.trim();
    if v.chars().all(|c| c.is_ascii_digit()) {
        return v.len() >= 8;
    }
    v.chars().count() >= 2
}

/// `gameName#tagLine` and its name part. The tag alone is not masked: tags
/// are short and shared (`TW2`, `ARAM`), so masking them would wipe log text.
fn name_secrets(full: &str) -> Vec<String> {
    let mut out = vec![full.to_string()];
    if let Some((name, _tag)) = full.split_once('#') {
        out.push(name.to_string());
    }
    out
}

/// Account names, puuids and friend names to redact from a diagnostics export.
/// Nothing here needs the client: names logged by earlier sessions come from
/// the log itself, so an export with the client closed is masked the same way.
/// `friends` is the client's friend list when it is open.
fn collect_diagnostics_secrets(
    cfg: &AppConfig,
    account: Option<&ActiveAccount>,
    friends: Option<&serde_json::Value>,
    records: &[match_history::MatchRecord],
    log: &str,
) -> Vec<String> {
    let mut secrets: Vec<String> = cfg.invite_friend_puuids.clone();
    if let Some(account) = account {
        secrets.push(account.puuid.clone());
        secrets.extend(name_secrets(&account.display_name));
    }
    for friend in friends.and_then(|f| f.as_array()).into_iter().flatten() {
        for key in ["gameName", "name", "puuid", "pid", "summonerId"] {
            match friend.get(key) {
                Some(serde_json::Value::String(v)) => secrets.push(v.clone()),
                Some(serde_json::Value::Number(n)) => secrets.push(n.to_string()),
                _ => {}
            }
        }
    }
    for record in records {
        if let Some(puuid) = &record.puuid {
            secrets.push(puuid.clone());
        }
        for player in record.detail.iter().flat_map(|d| &d.players) {
            secrets.extend(name_secrets(&player.name));
            secrets.push(player.puuid.clone());
            if player.summoner_id > 0 {
                secrets.push(player.summoner_id.to_string());
            }
        }
    }
    for name in health::log_names(log) {
        secrets.extend(name_secrets(&name));
    }
    secrets.retain(|s| is_redactable(s));
    secrets
}

/// Windows version line from `cmd /c ver`.
fn windows_version() -> String {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("cmd")
            .args(["/c", "ver"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default()
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::consts::OS.to_string()
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DiagnosticsResult {
    path: String,
    redactions: usize,
}

/// Write a diagnostics folder (version, connection state, the last log lines
/// and the config, with account and friend names masked) and open it. Nothing
/// is uploaded; the user decides whether to share it.
#[tauri::command]
async fn export_diagnostics(
    app: tauri::AppHandle,
    lcu: State<'_, SharedLcu>,
    config_state: State<'_, SharedConfig>,
    account_state: State<'_, SharedAccount>,
    poller: State<'_, Arc<LiveGamePoller>>,
    stamp: Option<String>,
) -> Result<DiagnosticsResult, String> {
    let stamp = stamp
        .filter(|s| config::is_backup_stamp(s))
        .unwrap_or_else(config::backup_timestamp_now);
    let dir = config::app_data_dir().join("diagnostics").join(format!("diag-{stamp}"));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let cfg = config_state.read().await.clone();
    let account = account_state.read().await.clone();
    let log_path = exec_log_path();
    let mut log = std::fs::read_to_string(log_path.with_extension("1.jsonl")).unwrap_or_default();
    log.push_str(&std::fs::read_to_string(&log_path).unwrap_or_default());
    let friends = lcu.fetch_friends().await;
    let records = match_history::read_records(&match_history_path());
    let secrets = collect_diagnostics_secrets(&cfg, account.as_ref(), friends.as_ref(), &records, &log);
    let view = connection_health_view(&app, &lcu, &poller).await;
    let mut redactions = 0;
    let mut write = |file: &str, text: &str| -> Result<(), String> {
        let (masked, n) = health::redact(text, &secrets);
        redactions += n;
        std::fs::write(dir.join(file), masked).map_err(|e| e.to_string())
    };

    let info = serde_json::json!({
        "appVersion": view.app_version,
        "windows": windows_version(),
        "createdAt": stamp,
        "phase": view.phase,
        "liveGameReachable": view.live_game_reachable,
        "connection": view.health,
        "configLoadFailed": ConfigManager::new().load_failed(),
    });
    write("info.json", &serde_json::to_string_pretty(&info).map_err(|e| e.to_string())?)?;

    write("exec-log.jsonl", &health::tail_lines(&log, DIAG_LOG_LINES))?;
    write("config.json", &serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?)?;
    // Our own text: written as is, so no name match can touch it.
    std::fs::write(
        dir.join("README.txt"),
        "ARAMPilot 診斷資料\r\n\r\n回報問題時可以把這個資料夾壓縮後附上。\r\n以下已遮罩成 [已遮罩]：執行紀錄裡記過的帳號名稱（含其他帳號與舊紀錄）、自動接受過邀請的好友、對戰紀錄裡的玩家名稱、所有「名稱#標籤」格式的文字、對戰紀錄裡玩家的召喚師 ID、puuid 與 UUID；LoL 用戶端開著時另外遮好友清單上的名稱。\r\n不帶 #標籤 的名稱只有出現在上面這些來源時才會被遮；送出前仍可自己打開檢查。\r\n",
    )
    .map_err(|e| e.to_string())?;

    let _ = open_in_explorer(&dir);
    Ok(DiagnosticsResult {
        path: dir.display().to_string(),
        redactions,
    })
}

/// `(kind, title, reason)` of an `lcu-log` event payload; `None` when it is not one.
fn lcu_log_fields(payload: &str) -> Option<(String, String, String)> {
    let v: serde_json::Value = serde_json::from_str(payload).ok()?;
    let field = |k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_owned);
    Some((field("kind")?, field("title")?, field("reason").unwrap_or_default()))
}

fn publish_exec_log<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>, path: &std::path::Path, date_time: (String, String),
    kind: &str, title: &str, reason: &str,
) {
    let (date, time) = date_time;
    if let Ok(seq) = write_exec_log(path, &date, &time, kind, title, reason) {
        let _ = app.emit("exec-log-row", serde_json::json!({
            "seq": seq, "time": time, "kind": kind, "title": title, "reason": reason
        }));
    }
}

/// Backend log lines are written here, not by the frontend: the main WebView is
/// destroyed while the app sits in the tray, and its lines would be lost.
fn persist_backend_logs<R: tauri::Runtime>(app: &tauri::AppHandle<R>, path: std::path::PathBuf) {
    let handle = app.clone();
    app.listen("lcu-log", move |event| {
        if let Some((kind, title, reason)) = lcu_log_fields(event.payload()) {
            publish_exec_log(&handle, &path, local_date_time(), &kind, &title, &reason);
        }
    });
}

/// Sequence watermark and newest-first rows, from the same locked snapshot.
#[tauri::command]
fn read_exec_log_tail() -> Result<(u64, Vec<match_history::LogLine>), String> {
    let seq = EXEC_LOG_SEQUENCE.lock().unwrap_or_else(|e| e.into_inner());
    let path = exec_log_path();
    let mut rows = Vec::new();
    for file in [&path, &path.with_extension("1.jsonl")] {
        let text = match std::fs::read_to_string(file) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        rows.extend(text.lines().rev().filter_map(|line| serde_json::from_str::<match_history::LogLine>(line).ok()).take(80 - rows.len()));
        if rows.len() == 80 { break; }
    }
    Ok((*seq, rows))
}

/// Frontend-originated log lines (the backend's own are written by `persist_backend_logs`).
#[tauri::command]
fn append_exec_log(app: tauri::AppHandle, time: String, kind: String, title: String, reason: String) {
    let (date, _) = local_date_time();
    publish_exec_log(&app, &exec_log_path(), (date, time), &kind, &title, &reason);
}

#[tauri::command]
async fn close_window(window: tauri::Window, state: State<'_, SharedConfig>) -> Result<(), String> {
    if state.read().await.close_to_tray {
        window.destroy().map_err(|e| e.to_string())
    } else {
        window.app_handle().exit(0);
        Ok(())
    }
}

/// Build the tray icon, its native menu, and the click handlers.
fn build_tray(
    app: &mut tauri::App,
    initial_cfg: &AppConfig,
    config_lock: SharedConfig,
) -> tauri::Result<()> {
    let status_lcu =
        MenuItem::with_id(app, "status_lcu", "LCU：等待客戶端...", false, None::<&str>)?;
    let status_phase =
        MenuItem::with_id(app, "status_phase", "狀態：等待連線", false, None::<&str>)?;
    let sep_status = PredefinedMenuItem::separator(app)?;
    let accept = CheckMenuItem::with_id(
        app,
        "toggle_accept",
        "自動接受對戰",
        true,
        initial_cfg.auto_accept,
        None::<&str>,
    )?;
    let card = CheckMenuItem::with_id(
        app,
        "toggle_card",
        "選卡建議（兩模式）",
        true,
        initial_cfg.aram_settings.auto_card_select && initial_cfg.mayhem_settings.auto_card_select,
        None::<&str>,
    )?;
    let bench = CheckMenuItem::with_id(
        app,
        "toggle_bench",
        "板凳建議（兩模式）",
        true,
        initial_cfg.aram_settings.auto_bench_swap && initial_cfg.mayhem_settings.auto_bench_swap,
        None::<&str>,
    )?;
    let trade = CheckMenuItem::with_id(
        app,
        "toggle_trade",
        "換角建議（兩模式）",
        true,
        initial_cfg.aram_settings.auto_trade && initial_cfg.mayhem_settings.auto_trade,
        None::<&str>,
    )?;
    let chat = CheckMenuItem::with_id(
        app,
        "toggle_chat",
        "換角發話建議",
        true,
        initial_cfg.auto_chat_on_swap,
        None::<&str>,
    )?;
    let ff = CheckMenuItem::with_id(
        app,
        "toggle_ff",
        "投降提醒",
        true,
        initial_cfg.ff_reminder,
        None::<&str>,
    )?;
    let sep_actions = PredefinedMenuItem::separator(app)?;
    let action_show = MenuItem::with_id(app, "action_show", "開啟主視窗", true, None::<&str>)?;
    let action_client =
        MenuItem::with_id(app, "action_open_client", "打開 LoL 用戶端", true, None::<&str>)?;
    let action_restart =
        MenuItem::with_id(app, "action_restart", "重新啟動", true, None::<&str>)?;
    let action_quit = MenuItem::with_id(app, "action_quit", "結束程式", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &status_lcu,
            &status_phase,
            &sep_status,
            &accept,
            &card,
            &bench,
            &trade,
            &chat,
            &ff,
            &sep_actions,
            &action_show,
            &action_client,
            &action_restart,
            &action_quit,
        ],
    )?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip(TRAY_TOOLTIP_IDLE)
        .on_menu_event(move |app, event| {
            let id = event.id().0.clone();
            match id.as_str() {
                "action_show" => show_main_window(app),
                "action_open_client" => {
                    let app = app.clone();
                    spawn(async move {
                        if let Some(lcu) = app.try_state::<SharedLcu>() {
                            let lcu = Arc::clone(lcu.inner());
                            let _ = minimize::open_client(&app, &lcu).await;
                        }
                    });
                }
                "action_restart" => dev_restart::request_restart(app.clone()),
                "action_quit" => app.exit(0),
                toggle if toggle.starts_with("toggle_") => {
                    let app = app.clone();
                    let config_lock = Arc::clone(&config_lock);
                    spawn(async move {
                        handle_tray_toggle(&app, &config_lock, &id).await;
                    });
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    let tray = builder.build(app)?;

    app.manage(TrayHandles {
        status_lcu,
        status_phase,
        accept,
        card,
        bench,
        trade,
        chat,
        ff,
        tray,
    });

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // A release build has no console and aborts on panic: show why before closing.
    fatal::install_panic_dialog();
    // One-time: move the pre-rename data folder to its new name before anything
    // reads it, so the single-instance ports come from the final folder. A
    // failed rename keeps the legacy folder in use and is retried next start.
    if let Some(app_data) = std::env::var_os("APPDATA") {
        match config::migrate_data_dir(&std::path::PathBuf::from(app_data)) {
            config::DataDirMigration::Moved => {
                eprintln!("data migration: renamed the legacy data folder to ARAMPilot")
            }
            config::DataDirMigration::Failed(error) => {
                eprintln!("data migration: could not rename the legacy data folder: {error}")
            }
            config::DataDirMigration::NotNeeded => {}
        }
    }
    // One instance per data directory: a second launch shows the first window and exits.
    let instance = single_instance::acquire(&single_instance::ports_for(&config::app_data_dir()));
    if matches!(instance, single_instance::Instance::AlreadyRunning) {
        return;
    }
    // One-time: merge the per-account config files into `config.json` before
    // anything loads, so the app starts on the user's real settings and rankings.
    let migration = config::migrate_account_configs(&config::app_data_dir());
    if migration.ran {
        eprintln!(
            "config migration: merged per-account files into config.json ({} ranking saves imported)",
            migration.imported_saves
        );
    }
    if let Some(error) = migration.error.as_deref() {
        eprintln!("config migration: {error}");
    }
    let config_mgr = ConfigManager::new();
    let (initial_config, initial_load_failed) = config_mgr.load_checked();
    // Match the Run key to the restored setting: re-point it at this executable
    // in case the install moved, or clear one left behind by another account.
    // Defaults from an unreadable file must not delete the user's key.
    if !initial_load_failed {
        config::sync_windows_auto_start(initial_config.auto_start, false);
    }
    let initial_config_for_tray = initial_config.clone();
    let shared_config: SharedConfig = Arc::new(RwLock::new(initial_config));
    let shared_account: SharedAccount = Arc::new(RwLock::new(None));

    let lcu_manager = Arc::new(LcuManager::new());
    let lcu_for_watcher = Arc::clone(&lcu_manager);
    let lcu_for_events = Arc::clone(&lcu_manager);
    let lcu_for_worker = Arc::clone(&lcu_manager);
    let lcu_for_status = Arc::clone(&lcu_manager);
    let config_for_worker = Arc::clone(&shared_config);
    let config_for_status = Arc::clone(&shared_config);
    let config_for_alert = Arc::clone(&shared_config);
    let config_for_tray = Arc::clone(&shared_config);
    let account_for_status = Arc::clone(&shared_account);
    let account_for_worker = Arc::clone(&shared_account);

    let live_poller = Arc::new(LiveGamePoller::new());
    let live_poller_for_events = Arc::clone(&live_poller);
    let live_poller_for_status = Arc::clone(&live_poller);

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(lcu_manager)
        .manage(shared_config)
        .manage(shared_account)
        .manage(live_poller)
        .register_asynchronous_uri_scheme_protocol("icon", |ctx, request, responder| {
            // The webview reaches custom schemes at `http://icon.localhost/<path>`.
            let Some(key) = icon_cache::parse_icon_path(request.uri().path()) else {
                responder.respond(
                    tauri::http::Response::builder()
                        .status(404)
                        .body(Vec::new())
                        .expect("static 404 response cannot fail to build"),
                );
                return;
            };
            // Only the inner Arc is cloned: the protocol handler must not hold
            // a `State` across an await point.
            let lcu: SharedLcu = ctx.app_handle().state::<SharedLcu>().inner().clone();
            tauri::async_runtime::spawn(async move {
                let response = match icon_cache::serve(&lcu, &icon_cache::cache_dir(), &key).await {
                    Some(bytes) => tauri::http::Response::builder()
                        .status(200)
                        .header("Content-Type", icon_cache::content_type(&key))
                        .header("Cache-Control", "no-store")
                        .body(bytes),
                    None => tauri::http::Response::builder().status(404).body(Vec::new()),
                };
                if let Ok(response) = response {
                    responder.respond(response);
                }
            });
        })
        .setup(move |app| {
            persist_backend_logs(app.handle(), exec_log_path());
            // Client windows a crashed run left hidden come back minimized.
            client_window::set_state_file(config::app_data_dir().join("hidden-client-windows.json"));
            let left_hidden = client_window::show_windows_left_hidden();
            if left_hidden > 0 {
                let _ = app.handle().emit(
                    "lcu-log",
                    serde_json::json!({
                        "kind": "act",
                        "title": "還原用戶端",
                        "reason": format!("上次 ARAMPilot 沒有正常關閉：把藏起的 {left_hidden} 個用戶端視窗還原成最小化"),
                    }),
                );
            }
            dev_restart::cleanup_old_exe_on_startup();
            if let single_instance::Instance::Primary(listener, earlier) = instance {
                let handle = app.handle().clone();
                single_instance::serve(listener, earlier, move || show_main_window(&handle));
            }
            // Tray icon, its menu, and the two-way config sync handlers.
            build_tray(
                app,
                &initial_config_for_tray,
                Arc::clone(&config_for_tray),
            )?;

            // `--minimized` (used by the Windows Run key) stays purely in the tray
            // without spawning WebView2 until the user opens the window.
            let start_minimized = std::env::args().any(|arg| arg == "--minimized");
            if !start_minimized {
                show_main_window(app.handle());
            }

            let app_handle = app.handle().clone();
            let mut status_rx = lcu_for_events.subscribe_status();
            let mut event_rx = lcu_for_events.subscribe_events();
            let mut alert_rx = live_poller_for_events.subscribe_alerts();
            // Start the watcher only now: a client already running at launch is
            // reported once, and a broadcast with no receiver yet would be lost.
            // Connection notices from the watcher go to the log (and its file).
            let mut notice_rx = lcu_for_events.subscribe_notices();
            let app_h_notice = app_handle.clone();
            spawn(async move {
                loop {
                    match notice_rx.recv().await {
                        Ok(n) => {
                            let _ = app_h_notice.emit(
                                "lcu-log",
                                serde_json::json!({ "kind": n.kind, "title": n.title, "reason": n.reason }),
                            );
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });
            minimize::start(
                app_handle.clone(),
                Arc::clone(&lcu_for_events),
                Arc::clone(&config_for_worker),
            );
            lcu_for_watcher.start_watcher();
            let tracker = Arc::new(tokio::sync::Mutex::new(ChampSelectSessionTracker::default()));
            // Shared with the `swap_bench_champion` / `get_champ_select_ui_state` commands.
            app.manage(Arc::clone(&tracker));
            let tracker_for_status = Arc::clone(&tracker);
            let rc_tracker = Arc::new(tokio::sync::Mutex::new(ReadyCheckTracker::default()));
            let rc_tracker_for_status = Arc::clone(&rc_tracker);
            // Post-game automations: auto play-again and auto start-queue.
            let auto_queue_tracker = Arc::new(tokio::sync::Mutex::new(postgame::AutoQueueTracker::default()));
            // Invitation ids this run already sent an accept for, so a failed
            // accept is not retried on every later event.
            let invite_tried = Arc::new(tokio::sync::Mutex::new(std::collections::HashSet::new()));

            // Background task: forward LCU connection status to frontend
            let app_h1 = app_handle.clone();
            spawn(async move {
                loop {
                    let status = match status_rx.recv().await {
                        Ok(s) => s,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    };
                    let _ = app_h1.emit("lcu-status", &status);

                    if status.connected && !status.resync {
                        backfill_after_connect(&app_h1, &lcu_for_status);
                        // Refresh the icon cache when the client's build version
                        // changed. Runs detached so it never delays the account
                        // sync and tray updates that follow.
                        let lcu_for_icons = Arc::clone(&lcu_for_status);
                        let app_for_icons = app_h1.clone();
                        spawn(async move {
                            if let Some(version) = icon_cache::refresh_if_version_changed(
                                &lcu_for_icons,
                                &icon_cache::cache_dir(),
                            )
                            .await
                            {
                                let _ = app_for_icons.emit("icons-updated", version);
                            }
                        });

                        // Show which account is logged in (the config is shared).
                        if !sync_active_account(&app_h1, &lcu_for_status, &account_for_status).await
                        {
                            retry_account_sync(
                                app_h1.clone(),
                                Arc::clone(&lcu_for_status),
                                Arc::clone(&account_for_status),
                            );
                        }
                    }

                    if status.connected {
                        let mut phase = lcu_for_status.fetch_gameflow_phase().await;
                        if status.resync {
                            // HTTP can still be warming up after the event socket opens.
                            if phase.is_none() {
                                phase = lcu_for_status.fetch_gameflow_phase().await;
                            }
                            let last = last_phase();
                            if let Some(now) = phase.as_deref() {
                                if resync_replay(&app_h1, &lcu_for_status, &tracker_for_status, last.as_deref(), now).await {
                                    let queue = lcu_for_status.fetch_current_queue().await;
                                    update_tray_status(&app_h1, true, status.port, Some(now), queue);
                                    continue;
                                }
                            } else {
                                let _ = app_h1.emit("lcu-log", serde_json::json!({
                                    "kind": "skip",
                                    "title": "暫時無法補同步 LCU 階段",
                                    "reason": "事件已訂閱，但讀不到目前階段，等下一筆階段事件",
                                }));
                            }
                        } else {
                            // A new client: its phase is the one handled from here on.
                            set_last_phase(phase.as_deref());
                            if phase.as_deref().is_some_and(|p| match_step(p) == MatchStep::Started) {
                                lcu_for_status.inject_event(lcu::LcuEvent {
                                    uri: "/lol-gameflow/v1/gameflow-phase".into(),
                                    event_type: "Update".into(),
                                    data: serde_json::json!(phase),
                                });
                                continue;
                            }
                        }
                        let queue = lcu_for_status.fetch_current_queue().await;
                        update_tray_status(&app_h1, true, status.port, phase.as_deref(), queue);

                        match phase.as_deref() {
                            Some("ReadyCheck") => {
                                if let Some(rc_data) = lcu_for_status.fetch_ready_check().await {
                                    handle_ready_check_event(
                                        &rc_data,
                                        &app_h1,
                                        &lcu_for_status,
                                        &config_for_status,
                                        &rc_tracker_for_status,
                                        Some(queue),
                                    )
                                    .await;
                                }
                            }
                            Some("InProgress") => {
                                // A client that connects mid-game must still arm the reminder.
                                let cfg = config_for_status.read().await.clone();
                                start_ff_poller(&lcu_for_status, &live_poller_for_status, &cfg, Some(queue))
                                    .await;
                            }
                            Some("ChampSelect") => {
                                // A client that connects mid-champ-select evaluates the live session immediately.
                                if let Ok(session) =
                                    lcu_for_status.fetch_champ_select_session().await
                                {
                                    let synthetic = lcu::LcuEvent {
                                        uri: "/lol-champ-select/v1/session".to_string(),
                                        event_type: "Update".to_string(),
                                        data: session,
                                    };
                                    let _ = app_h1.emit("lcu-event", &synthetic);
                                    handle_champ_select_event(
                                        &synthetic,
                                        &app_h1,
                                        &lcu_for_status,
                                        &config_for_status,
                                        &tracker_for_status,
                                    )
                                    .await;
                                }
                            }
                            _ => {}
                        }
                    } else {
                        set_last_phase(None);
                        update_tray_status(&app_h1, false, None, None, modes::QueueInfo::default());
                        reset_champ_select_tracker(&app_h1, &tracker_for_status).await;
                        rc_tracker_for_status.lock().await.reset();
                        live_poller_for_status.stop_polling().await;
                        let cfg = config_for_status.read().await.clone();
                        if cfg.client_close_action == "exit" {
                            app_h1.exit(0);
                        }
                    }
                }
            });

            // Background task: forward FF reminders to the frontend
            let app_h_alert = app_handle.clone();
            spawn(async move {
                loop {
                    let msg = match alert_rx.recv().await {
                        Ok(m) => m,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    };
                    let cfg = config_for_alert.read().await.clone();
                    // Re-check at fire time: the switch or the modes may have
                    // changed since the poller was armed.
                    if !ff_game_queue().is_some_and(|queue| modes::ff_reminder_allowed(&cfg, queue)) {
                        continue;
                    }
                    // Played here, not in the page: the webview is gone once
                    // the window was closed to the tray.
                    if cfg.ff_play_sound {
                        sound::play_alert();
                    }
                    // The frontend logs this alert itself, so no duplicate `lcu-log`.
                    let _ = app_h_alert.emit("lcu-ff-alert", &msg);
                }
            });

            // Background task: forward LCU events and run ChampSelect / ReadyCheck state machine
            let app_h2 = app_handle.clone();
            let poller_for_gameflow = Arc::clone(&live_poller_for_events);
            spawn(async move {
                loop {
                    let event = match event_rx.recv().await {
                        Ok(ev) => ev,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    };
                    let _ = app_h2.emit("lcu-event", &event);

                    if event.uri == "/lol-matchmaking/v1/ready-check" {
                        let queue = update_ready_check_panel(
                            &event.data,
                            &app_h2,
                            &lcu_for_worker,
                            &config_for_worker,
                        )
                        .await;
                        handle_ready_check_event(
                            &event.data,
                            &app_h2,
                            &lcu_for_worker,
                            &config_for_worker,
                            &rc_tracker,
                            queue,
                        )
                        .await;
                    } else if event.uri == "/lol-champ-select/v1/session" {
                        let handle_started = Instant::now();
                        handle_champ_select_event(
                            &event,
                            &app_h2,
                            &lcu_for_worker,
                            &config_for_worker,
                            &tracker,
                        )
                        .await;
                        // A Delete event already logged and reset this session's timing.
                        if event.event_type != "Delete" {
                            let handle_ms = handle_started.elapsed().as_secs_f64() * 1000.0;
                            tracker.lock().await.event_timing.record(handle_ms);
                        }
                    } else if event.uri == "/lol-summoner/v1/current-summoner" {
                        // Account login / switch without an LCU reconnect (watcher
                        // sees no port/token change, so no status event fires).
                        let _ = sync_active_account(&app_h2, &lcu_for_worker, &account_for_worker)
                            .await;
                    } else if event.uri == "/lol-lobby/v2/lobby" {
                        // Party membership / readiness changed while in the lobby:
                        // retry the auto start-queue while it is still armed.
                        let armed = auto_queue_tracker.lock().await.armed;
                        if armed {
                            try_auto_queue(
                                &app_h2,
                                &lcu_for_worker,
                                &config_for_worker,
                                &auto_queue_tracker,
                            )
                            .await;
                        }
                    } else if event.uri == lcu::RECEIVED_INVITATIONS_URI {
                        try_accept_invite(
                            &app_h2,
                            &lcu_for_worker,
                            &config_for_worker,
                            &invite_tried,
                        )
                        .await;
                    } else if event.uri == "/lol-gameflow/v1/gameflow-phase" {
                        let phase = event.data.as_str().unwrap_or("");
                        set_last_phase(Some(phase));
                        track_match_phase(&app_h2, &lcu_for_worker, &tracker, phase).await;
                        if phase == "None" || phase == "Lobby" {
                            reset_champ_select_tracker(&app_h2, &tracker).await;
                            // An invitation that arrived during a game becomes
                            // acceptable once the client is back to the lobby.
                            try_accept_invite(
                                &app_h2,
                                &lcu_for_worker,
                                &config_for_worker,
                                &invite_tried,
                            )
                            .await;
                        }
                        // One queue lookup per phase change, shared by auto-accept, tray and ff reminder.
                        let queue = lcu_for_worker.fetch_current_queue().await;
                        let kind = queue.kind();
                        if phase != "ReadyCheck" {
                            rc_tracker.lock().await.reset();
                            end_ready_check_panel(&app_h2);
                        } else if let Some(rc_data) = lcu_for_worker.fetch_ready_check().await {
                            let _ = update_ready_check_panel(&rc_data, &app_h2, &lcu_for_worker, &config_for_worker).await;
                            handle_ready_check_event(
                                &rc_data,
                                &app_h2,
                                &lcu_for_worker,
                                &config_for_worker,
                                &rc_tracker,
                                Some(queue),
                            )
                            .await;
                        }
                        let port = lcu_for_worker.get_auth().await.map(|auth| auth.port);
                        update_tray_status(&app_h2, true, port, Some(phase), queue);
                        if phase == "InProgress" {
                            let cfg = config_for_worker.read().await.clone();
                            start_ff_poller(&lcu_for_worker, &poller_for_gameflow, &cfg, Some(queue)).await;
                        } else {
                            // EndOfGame / PreEndOfGame / WaitingForStats / ... all end the game.
                            poller_for_gameflow.stop_polling().await;
                        }

                        // Post-game automations: skip the stats screen and restart the queue
                        // as party leader once everyone is back. One automation per finished game.
                        let cfg = config_for_worker.read().await.clone();
                        let queue_ok = modes::feature_allows(&cfg, modes::Feature::AutoStartQueue, kind);
                        let honor_ok = modes::feature_allows(&cfg, modes::Feature::AutoHonorParty, kind);
                        let play_again_ok = modes::feature_allows(&cfg, modes::Feature::AutoPlayAgain, kind);
                        match phase {
                            "Matchmaking" => {
                                // The player is queued (by us or by hand): remember the
                                // party size for the next game and disarm, so a queue the
                                // player cancels later never restarts on its own.
                                if let Some(lobby) = lcu_for_worker.fetch_lobby().await {
                                    let snapshot = postgame::lobby_snapshot(&lobby);
                                    let (party_puuids, own_puuid) =
                                        postgame::lobby_party_puuids(&lobby);
                                    let mut tr = auto_queue_tracker.lock().await;
                                    tr.last_party_size = snapshot.members;
                                    tr.party_puuids = party_puuids;
                                    tr.own_puuid = own_puuid;
                                    tr.armed = false;
                                    tr.last_wait_log = None;
                                }
                            }
                            "WaitingForStats" | "PreEndOfGame" => {
                                if cfg.master_enabled && cfg.auto_start_queue && queue_ok {
                                    auto_queue_tracker.lock().await.armed = true;
                                }
                                if cfg.master_enabled
                                    && ((cfg.auto_honor_party && honor_ok) || (cfg.auto_start_queue && queue_ok))
                                {
                                    fill_party_from_game(&lcu_for_worker, &auto_queue_tracker).await;
                                }
                                // Honor before play-again resets the ballot.
                                if cfg.master_enabled && cfg.auto_honor_party && honor_ok {
                                    try_auto_honor(&app_h2, &lcu_for_worker, &config_for_worker, &auto_queue_tracker, kind)
                                        .await;
                                }
                                if phase == "PreEndOfGame"
                                    && cfg.master_enabled
                                    && ((cfg.auto_play_again && play_again_ok) || (cfg.auto_honor_party && honor_ok))
                                {
                                    advance_pre_end_of_game(&app_h2, &lcu_for_worker, &config_for_worker, &auto_queue_tracker, kind)
                                        .await;
                                }
                            }
                            "EndOfGame" => {
                                if cfg.master_enabled && cfg.auto_start_queue && queue_ok {
                                    auto_queue_tracker.lock().await.armed = true;
                                }
                                // The ballot is reset by play-again, so honor first.
                                if cfg.master_enabled && cfg.auto_honor_party && honor_ok {
                                    try_auto_honor(&app_h2, &lcu_for_worker, &config_for_worker, &auto_queue_tracker, kind)
                                        .await;
                                }
                                let play_again = {
                                    let current = config_for_worker.read().await;
                                    current.master_enabled && current.auto_play_again
                                        && modes::feature_allows(&current, modes::Feature::AutoPlayAgain, kind)
                                };
                                if play_again {
                                    match lcu_for_worker.play_again().await {
                                        Ok(()) => {
                                            let _ = app_h2.emit(
                                                "lcu-log",
                                                serde_json::json!({
                                                    "kind": "act",
                                                    "title": "已自動跳過結算畫面",
                                                    "reason": "POST /lol-lobby/v2/play-again",
                                                }),
                                            );
                                        }
                                        Err(e) => {
                                            let _ = app_h2.emit(
                                                "lcu-log",
                                                serde_json::json!({
                                                    "kind": "err",
                                                    "title": "自動回大廳失敗",
                                                    "reason": e,
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                            "Lobby" => {
                                let armed = auto_queue_tracker.lock().await.armed;
                                if armed {
                                    try_auto_queue(
                                        &app_h2,
                                        &lcu_for_worker,
                                        &config_for_worker,
                                        &auto_queue_tracker,
                                    )
                                    .await;
                                }
                            }
                            // Any other game phase means the lobby flow is over.
                            "ChampSelect" | "InProgress" | "None" | "ReadyCheck" | "GameStart" => {
                                auto_queue_tracker.lock().await.armed = false;
                            }
                            _ => {}
                        }
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_update::check_prerelease_update,
            get_connection_status,
            get_champions,
            get_champion_mastery,
            get_current_queue_id,
            get_gameflow_phase,
            get_current_match,
            get_champ_select_session,
            get_champ_select_ui_state,
            get_friend_directory,
            apply_summoner_spells,
            get_app_config,
            normalize_config_json,
            save_app_config,
            get_active_account,
            backup_config_snapshot,
            daily_config_backup,
            swap_bench_champion,
            pick_champion_card,
            accept_trade_request,
            decline_trade_request,
            send_trade_chat,
            skip_trade_chat,
            dev_start_custom_test,
            dev_quit_champ_select,
            minimize_window,
            close_window,
            set_ui_scale,
            toggle_maximize_window,
            append_exec_log,
            read_exec_log_tail,
            get_match_history,
            get_match_item_names,
            get_guide_names,
            open_guide_source,
            send_friend_request,
            invite_to_lobby,
            block_player,
            get_reported_players,
            report_match_player,
            get_connection_health,
            export_diagnostics,
            open_data_folder,
            get_data_folder,
            list_config_backups,
            restore_config_backup,
            play_alert_sound,
            push_ranking_version,
            list_ranking_versions,
            read_ranking_version,
            delete_ranking_versions,
            open_lol_client,
            ready_check_accept,
            ready_check_decline,
            get_client_panel_state
        ])
        .build(tauri::generate_context!())
        .unwrap_or_else(|error| {
            fatal::show_error(&fatal::startup_error_text(&error.to_string()));
            std::process::exit(1);
        })
        .run(|_app, event| match event {
            tauri::RunEvent::ExitRequested { api, code: None, .. } => api.prevent_exit(),
            tauri::RunEvent::Exit => {
                save_open_match();
                // Nothing the app hid stays hidden behind it.
                minimize::on_exit();
            }
            _ => {}
        });
}

/// Queue of the game the surrender reminder was last armed for, so an alert
/// that fires later can re-check the modes the user has selected by then.
static FF_GAME_QUEUE: std::sync::Mutex<Option<modes::QueueInfo>> = std::sync::Mutex::new(None);

fn set_ff_game_queue(queue: Option<modes::QueueInfo>) {
    *FF_GAME_QUEUE.lock().unwrap_or_else(|e| e.into_inner()) = queue;
}

fn ff_game_queue() -> Option<modes::QueueInfo> {
    *FF_GAME_QUEUE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Make the running game follow a config that just replaced `before`: the kill
/// threshold at once, and the reminder itself when its switch or modes changed.
/// Every path that swaps the live config calls this (page save, tray, restore).
fn apply_reminder_change(
    before: &AppConfig,
    after: &AppConfig,
    lcu: &SharedLcu,
    poller: &Arc<LiveGamePoller>,
    config: &SharedConfig,
) {
    poller.set_kill_threshold(after.ff_kill_diff_threshold);
    let changed = before.master_enabled != after.master_enabled
        || before.ff_reminder != after.ff_reminder
        || before.mode_scope != after.mode_scope
        || before.feature_mode_overrides != after.feature_mode_overrides;
    if changed && last_phase().as_deref() == Some("InProgress") {
        let (lcu, poller, config) = (Arc::clone(lcu), Arc::clone(poller), Arc::clone(config));
        spawn(async move { sync_ff_poller(&lcu, &poller, &config).await });
    }
}

/// Start or stop the current game's reminder after a change to its switch
/// or modes. Stopping keeps the poller's per-game dedup, so turning a mode
/// off and on again never repeats an alert this game already had.
async fn sync_ff_poller(lcu: &SharedLcu, poller: &Arc<LiveGamePoller>, config: &SharedConfig) {
    if last_phase().as_deref() != Some("InProgress") {
        return;
    }
    let queue = lcu.fetch_current_queue().await;
    let cfg = config.read().await.clone();
    if last_phase().as_deref() != Some("InProgress") {
        return;
    }
    if modes::ff_reminder_allowed(&cfg, queue) {
        start_ff_poller(lcu, poller, &cfg, Some(queue)).await;
    } else if poller.is_polling() {
        set_ff_game_queue(Some(queue));
        poller.stop_polling().await;
    }
}

/// Arm the live-game poller when the reminder is enabled for the current queue.
/// `known_queue_id` is the caller's lookup for this phase; `None` fetches it here.
async fn start_ff_poller(
    lcu: &SharedLcu,
    poller: &Arc<LiveGamePoller>,
    cfg: &AppConfig,
    known_queue: Option<modes::QueueInfo>,
) {
    if !(cfg.master_enabled && cfg.ff_reminder) {
        return;
    }
    let queue = match known_queue {
        Some(q) => q,
        None => lcu.fetch_current_queue().await,
    };
    set_ff_game_queue(Some(queue));
    // Only in the selected modes, and never outside ARAM / Mayhem.
    if !modes::ff_reminder_allowed(cfg, queue) {
        return;
    }
    let time = if is_mayhem_queue(queue.id) { &cfg.ff_time_mayhem } else { &cfg.ff_time_aram };
    // `ff_lead_sec` is folded into the times on load and on every save.
    let seconds = config::parse_ff_time(time);
    poller.set_kill_threshold(cfg.ff_kill_diff_threshold);
    Arc::clone(poller).start_polling(seconds);
}

#[derive(Default)]
struct ReadyCheckTracker {
    accepted_this_phase: bool,
    timer_running: bool,
    generation: u64,
}

impl ReadyCheckTracker {
    fn reset(&mut self) {
        self.accepted_this_phase = false;
        self.timer_running = false;
        self.generation = self.generation.wrapping_add(1);
    }
}

/// When the lobby snapshot from `Matchmaking` is missing (the app started
/// mid-game), read the premade group from the gameflow session instead, so
/// auto honor knows the party and auto start-queue waits for all of it.
async fn fill_party_from_game(
    lcu: &SharedLcu,
    tracker_lock: &Arc<tokio::sync::Mutex<postgame::AutoQueueTracker>>,
) {
    if !tracker_lock.lock().await.party_puuids.is_empty() {
        return;
    }
    let Some(own) = lcu
        .fetch_current_summoner()
        .await
        .and_then(|s| s.get("puuid").and_then(|v| v.as_str()).map(str::to_string))
    else {
        return;
    };
    let Some(flow) = lcu.fetch_gameflow_session().await else {
        return;
    };
    let party = postgame::premade_puuids(&flow, &own);
    if party.is_empty() {
        return;
    }
    let mut tr = tracker_lock.lock().await;
    if tr.party_puuids.is_empty() {
        tr.last_party_size = tr.last_party_size.max(party.len());
        tr.party_puuids = party;
        tr.own_puuid = Some(own);
    }
}

/// Accept the oldest pending party invitation from a friend the user chose,
/// but only while the player is idle (no game in progress). Each invitation id
/// is tried once per run, so a failed accept is not retried on every event.
///
/// Logs nothing when nobody chose a friend, the player is busy, or no
/// invitation matches: the automation must stay quiet when it has nothing to do.
async fn try_accept_invite(
    app: &tauri::AppHandle,
    lcu: &SharedLcu,
    config_lock: &SharedConfig,
    tried: &Arc<tokio::sync::Mutex<std::collections::HashSet<String>>>,
) {
    let cfg = config_lock.read().await.clone();
    // Off by default, and off as long as the user chose nobody.
    if !(cfg.master_enabled
        && cfg.auto_accept_invites
        && !(cfg.invite_friend_groups.is_empty() && cfg.invite_friend_puuids.is_empty()))
    {
        return;
    }

    let Some(phase) = lcu.fetch_gameflow_phase().await else {
        return;
    };
    let members = match phase.as_str() {
        "Lobby" => lcu.fetch_lobby().await.and_then(|lobby| {
            lobby
                .get("members")
                .and_then(|members| members.as_array())
                .map(|members| members.len())
        }),
        _ => None,
    };
    if !invites::idle_for_invite(&phase, members) {
        return;
    }

    let Some(invitations) = lcu.fetch_received_invitations().await else {
        return;
    };
    let Some(friends) = lcu.fetch_friends().await else {
        return;
    };
    let picked = {
        let mut tried = tried.lock().await;
        // Leftovers of a long session must not grow without bound.
        if tried.len() > 100 {
            tried.clear();
        }
        let picked = invites::pick_invitation(
            &invitations,
            &friends,
            &cfg.invite_friend_groups,
            &cfg.invite_friend_puuids,
            &tried,
        );
        // Insert before the send: a second event must not send the same accept.
        if let Some((id, _)) = &picked {
            tried.insert(id.clone());
        }
        picked
    };
    let Some((id, sender)) = picked else {
        return;
    };

    match lcu.accept_invitation(&id).await {
        Ok(lcu::InvitationAcceptance::Accepted) => {
            let _ = app.emit(
                "lcu-log",
                serde_json::json!({
                    "kind": "act",
                    "title": "已自動接受組隊邀請",
                    "reason": format!(
                        "{} 的邀請：POST {}/{{id}}/accept",
                        sender,
                        lcu::RECEIVED_INVITATIONS_URI
                    ),
                }),
            );
        }
        Ok(lcu::InvitationAcceptance::NoLongerAvailable) => {
            let _ = app.emit(
                "lcu-log",
                serde_json::json!({
                    "kind": "skip",
                    "title": "略過已失效的組隊邀請",
                    "reason": "送出接受時，LCU 已找不到這筆邀請（404 Not Found）",
                }),
            );
        }
        Err(e) => {
            let _ = app.emit(
                "lcu-log",
                serde_json::json!({
                    "kind": "err",
                    "title": "自動接受組隊邀請失敗",
                    "reason": e,
                }),
            );
        }
    }
}

/// Honor every premade party ally on the post-game ballot, at most once per
/// finished game. Must run before `play_again`, which resets the ballot.
///
/// Solo games, an empty party and a missing ballot log nothing. The `gameId`
/// is recorded inside the same lock hold as the decision, and no tracker lock
/// is held across the LCU HTTP calls.
async fn try_auto_honor(
    app: &tauri::AppHandle,
    lcu: &SharedLcu,
    config_lock: &SharedConfig,
    tracker_lock: &Arc<tokio::sync::Mutex<postgame::AutoQueueTracker>>,
    kind: modes::QueueKind,
) {
    // Fetch before taking the tracker lock: the caller is on the game-flow
    // thread, and this await must not extend a lock guard.
    let Some(ballot) = lcu.fetch_honor_ballot().await else {
        return;
    };
    let Some(game_id) = postgame::ballot_game_id(&ballot) else {
        return;
    };
    let (wanted, party, own) = {
        let tr = tracker_lock.lock().await;
        if tr.honored_game_id == Some(game_id) {
            return;
        }
        let wanted = postgame::honor_targets(&ballot, &tr.party_puuids, tr.own_puuid.as_deref());
        (wanted, tr.party_puuids.clone(), tr.own_puuid.clone())
    };
    if wanted.is_empty() {
        return;
    }
    let leftover = postgame::leftover_votes(&ballot, wanted.len());
    let ballot_before = ballot.clone();

    // Right after the game the honor server can still be unreachable
    // (2026-11-19: every POST answered 200 "failed_to_contact_honor_server"
    // and the ballot read back 0/3). Only the ballot read-back proves an
    // honor counted, so retry until it does. Phase events are handled in
    // order on this thread, so play-again waits for this loop to finish.
    let mut ballot = ballot;
    let mut replies: Vec<String> = Vec::new();
    let mut attempt = 1;
    let (recorded, outcome, votes_text) = loop {
        let pending = postgame::honor_targets(&ballot, &party, own.as_deref());
        for (summoner_id, puuid) in pending.iter().filter(|t| wanted.contains(t)) {
            {
                let cfg = config_lock.read().await;
                if !(cfg.master_enabled && cfg.auto_honor_party
                    && modes::feature_allows(&cfg, modes::Feature::AutoHonorParty, kind)) {
                    return;
                }
            }
            match lcu.honor_player(*summoner_id, puuid, game_id).await {
                Ok(reply) | Err(reply) => replies.push(reply),
            }
        }
        let after = lcu.fetch_honor_ballot().await;
        let recorded = after.as_ref().map(|b| postgame::honored_count(b, &wanted));
        let votes_text = postgame::votes_text(&ballot_before, after.as_ref());
        let outcome = postgame::honor_outcome(
            recorded,
            wanted.len(),
            attempt,
            postgame::HONOR_MAX_ATTEMPTS,
        );
        match (outcome, after) {
            (postgame::HonorOutcome::Retry, Some(b)) => {
                ballot = b;
                attempt += 1;
                tokio::time::sleep(std::time::Duration::from_millis(postgame::HONOR_RETRY_MS))
                    .await;
            }
            (outcome, _) => break (recorded, outcome, votes_text),
        }
    };
    {
        let mut tr = tracker_lock.lock().await;
        tr.honored_game_id = Some(game_id);
        if outcome == postgame::HonorOutcome::Done {
            tr.honor_done_game_id = Some(game_id);
            tr.honor_leftover_votes = leftover;
            tr.honor_done_at = Some(Instant::now());
        }
    }

    let recorded_text = recorded
        .map_or("讀不到按讚資料".to_string(), |n| format!("{}/{}", n, wanted.len()));
    let (kind, title) = if outcome == postgame::HonorOutcome::Done {
        ("act", "已自動按讚組排隊友")
    } else {
        ("err", "自動按讚沒有成功")
    };
    let _ = app.emit(
        "lcu-log",
        serde_json::json!({
            "kind": kind,
            "title": title,
            "reason": format!(
                "按讚 {} 位組排隊友，試了 {} 次；LCU 已按名單 {}；{}；{}回應：{}",
                wanted.len(),
                attempt,
                recorded_text,
                votes_text,
                if outcome == postgame::HonorOutcome::Done && leftover > 0 {
                    format!("還有 {} 票，留 3 秒讓你手動按；", leftover)
                } else {
                    String::new()
                },
                replies.join("／")
            ),
        }),
    );
}

/// Close the post-game screens the player has nothing to decide on: mastery
/// level-ups, and the honor screen once every party honor landed (its leftover
/// votes would otherwise hold it open for its whole timer). Polls while the
/// client stays in `PreEndOfGame`; any other screen is logged once and left.
async fn advance_pre_end_of_game(
    app: &tauri::AppHandle,
    lcu: &SharedLcu,
    config_lock: &SharedConfig,
    tracker_lock: &Arc<tokio::sync::Mutex<postgame::AutoQueueTracker>>,
    kind: modes::QueueKind,
) {
    const POLL: std::time::Duration = std::time::Duration::from_millis(500);
    const MAX_POLLS: u32 = 30;
    const MAX_TRIES_PER_SCREEN: u32 = 3;
    let mut last: Option<(String, u32)> = None;
    let mut last_left = None;
    for _ in 0..MAX_POLLS {
        if lcu.fetch_gameflow_phase().await.as_deref() != Some("PreEndOfGame") {
            return;
        }
        let Some(name) = lcu.fetch_pre_end_sequence_event().await else {
            return;
        };
        let honor_finished = match lcu.fetch_honor_ballot().await {
            Some(ballot) => {
                let game_id = postgame::ballot_game_id(&ballot);
                let tr = tracker_lock.lock().await;
                game_id.is_some()
                    && tr.honor_done_game_id == game_id
                    && postgame::honor_screen_may_close(
                        tr.honor_leftover_votes,
                        tr.honor_done_at.map_or(std::time::Duration::MAX, |t| t.elapsed()),
                    )
            }
            None => false,
        };
        match postgame::pre_end_action(&name, honor_finished) {
            postgame::PreEndAction::Nothing => {
                last_left = None;
                last = None;
            }
            postgame::PreEndAction::Leave => {
                if last_left.as_ref() != Some(&name) {
                    let _ = app.emit(
                        "lcu-log",
                        serde_json::json!({
                            "kind": "skip",
                            "title": "賽後畫面留給玩家",
                            "reason": format!("目前畫面：{}", name),
                        }),
                    );
                    last_left = Some(name);
                }
                last = None;
            }
            postgame::PreEndAction::Complete => {
                {
                    let cfg = config_lock.read().await;
                    let play_again = cfg.auto_play_again
                        && modes::feature_allows(&cfg, modes::Feature::AutoPlayAgain, kind);
                    let honor = cfg.auto_honor_party
                        && modes::feature_allows(&cfg, modes::Feature::AutoHonorParty, kind);
                    if !(cfg.master_enabled && (play_again || honor)) {
                        return;
                    }
                }
                last_left = None;
                let tries = match &last {
                    Some((prev, n)) if *prev == name => n + 1,
                    _ => 1,
                };
                if tries > MAX_TRIES_PER_SCREEN {
                    let _ = app.emit(
                        "lcu-log",
                        serde_json::json!({
                            "kind": "err",
                            "title": "賽後畫面關不掉",
                            "reason": format!("{} 送了 {} 次確認還在", name, MAX_TRIES_PER_SCREEN),
                        }),
                    );
                    return;
                }
                let (kind, title, reply) = match lcu.complete_pre_end_sequence_event(&name).await {
                    Ok(reply) => ("act", "已關閉賽後畫面", reply),
                    Err(reply) => ("err", "關閉賽後畫面失敗", reply),
                };
                let _ = app.emit(
                    "lcu-log",
                    serde_json::json!({
                        "kind": kind,
                        "title": title,
                        "reason": format!("{}：POST /lol-pre-end-of-game/v1/complete；回應：{}", name, reply),
                    }),
                );
                last = Some((name, tries));
            }
        }
        tokio::time::sleep(POLL).await;
    }
}

/// Run the auto start-queue automation for a lobby event / Lobby phase.
///
/// Fires at most once per finished game: the tracker is disarmed inside the
/// same lock hold as the decision, before any await that could let a second
/// event re-enter. No tracker lock guard is held across the LCU HTTP awaits.
async fn try_auto_queue(
    app: &tauri::AppHandle,
    lcu: &SharedLcu,
    config_lock: &SharedConfig,
    tracker_lock: &Arc<tokio::sync::Mutex<postgame::AutoQueueTracker>>,
) {
    // A stale armed flag with the feature switched off must not queue later.
    let cfg = config_lock.read().await.clone();
    {
        let mut tr = tracker_lock.lock().await;
        if !tr.armed || !cfg.master_enabled || !cfg.auto_start_queue {
            tr.armed = false;
            return;
        }
    }

    // No lobby to inspect (client gone, lobby left): stay armed and wait for
    // a later lobby event or phase change.
    let Some(lobby) = lcu.fetch_lobby().await else {
        return;
    };
    let snapshot = postgame::lobby_snapshot(&lobby);
    let queue_allowed = auto_queue_allowed(&*config_lock.read().await, &lobby);
    let allow_solo = cfg.auto_start_queue_solo;
    let decision = {
        let mut tr = tracker_lock.lock().await;
        let decision = postgame::decide_auto_queue(&tr, &snapshot, queue_allowed, allow_solo);
        if matches!(decision, postgame::AutoQueueDecision::Start) {
            // Disarm before any await: a second event must not re-enter and
            // send a second search for the same finished game.
            tr.armed = false;
        }
        decision
    };

    match decision {
        postgame::AutoQueueDecision::GiveUp { reason } => {
            tracker_lock.lock().await.armed = false;
            let _ = app.emit(
                "lcu-log",
                serde_json::json!({
                    "kind": "skip",
                    "title": "不自動開始配對",
                    "reason": reason,
                }),
            );
        }
        postgame::AutoQueueDecision::Wait { reason } => {
            let mut tr = tracker_lock.lock().await;
            // Stay armed; log only when the reason changed so lobby updates
            // while waiting do not spam the log with the same line.
            if tr.last_wait_log.as_deref() != Some(reason.as_str()) {
                let _ = app.emit(
                    "lcu-log",
                    serde_json::json!({
                        "kind": "skip",
                        "title": "等待自動開始配對",
                        "reason": reason,
                    }),
                );
                tr.last_wait_log = Some(reason);
            }
        }
        postgame::AutoQueueDecision::Start => {
            // Let the post-game screen settle before re-checking the lobby.
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            let Some(lobby) = lcu.fetch_lobby().await else {
                // Lobby vanished mid-check: re-arm, a later event retries.
                tracker_lock.lock().await.armed = true;
                return;
            };
            let snapshot = postgame::lobby_snapshot(&lobby);
            let (queue_allowed, allow_solo) = {
                let cfg = config_lock.read().await;
                (auto_queue_allowed(&cfg, &lobby), cfg.auto_start_queue_solo)
            };
            let still_start = {
                let tr = tracker_lock.lock().await;
                matches!(
                    postgame::decide_auto_queue(&tr, &snapshot, queue_allowed, allow_solo),
                    postgame::AutoQueueDecision::Start
                )
            };
            if !still_start {
                tracker_lock.lock().await.armed = true;
                return;
            }
            let needed = tracker_lock.lock().await.last_party_size.max(1);
            {
                let cfg = config_lock.read().await;
                if !(cfg.master_enabled && cfg.auto_start_queue && auto_queue_allowed(&cfg, &lobby)) {
                    return;
                }
            }
            match lcu.start_matchmaking_search().await {
                Ok(()) => {
                    let _ = app.emit(
                        "lcu-log",
                        serde_json::json!({
                            "kind": "act",
                            "title": "已自動開始配對",
                            "reason": format!("房主自動開始配對（大廳 {}/{}）", snapshot.members, needed),
                        }),
                    );
                }
                Err(e) => {
                    let _ = app.emit(
                        "lcu-log",
                        serde_json::json!({
                            "kind": "err",
                            "title": "自動開始配對失敗",
                            "reason": e,
                        }),
                    );
                }
            }
        }
    }
}

fn auto_queue_allowed(cfg: &AppConfig, lobby: &serde_json::Value) -> bool {
    let queue_id = lcu::resolve_queue_id_from_session_or_lobby(None, Some(lobby));
    let is_ranked = lcu::queue_is_ranked(None, Some(lobby));
    modes::feature_allows(cfg, modes::Feature::AutoStartQueue, modes::queue_kind(queue_id, is_ranked))
}

/// Brings the app to the front for the ready-check panel, with the alert
/// sound. It is not kept on top, so another window the player picks covers it.
fn raise_ready_check_panel(app: &tauri::AppHandle, why: &str) {
    // Only for a ready check that is still on.
    let Some(view) = client_panel::mark_raised() else {
        return;
    };
    let _ = app.emit("client-ready-check", &view);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        show_main_window(&handle);
        if let Some(window) = handle.get_webview_window("main") {
            let _ = window.set_focus();
        }
    });
    sound::play_alert();
    minimize::note_panel_shown();
    let _ = app.emit(
        "lcu-log",
        serde_json::json!({ "kind": "act", "title": "跳出手動接受面板", "reason": why }),
    );
}

/// The app's ready-check panel: follows every ready-check event, and on a new
/// ready check decides whether the app must come forward (the client is about
/// to be hidden and auto accept will not answer). Returns the queue it looked
/// up for a new ready check, so the auto-accept handler need not ask again.
async fn update_ready_check_panel(
    data: &serde_json::Value,
    app: &tauri::AppHandle,
    lcu: &SharedLcu,
    config: &SharedConfig,
) -> Option<modes::QueueInfo> {
    let (active, response, _) = client_panel::read(data);
    let mut queue = None;
    let mut raise = false;
    if active && !client_panel::is_active() {
        let info = lcu.fetch_current_queue().await;
        let cfg = config.read().await.clone();
        let kind = info.kind();
        raise = response == "None" && minimize::should_raise_panel(&cfg, kind);
        client_panel::begin(minimize::auto_accept_applies(&cfg, kind), false);
        queue = Some(info);
    }
    let view = client_panel::update(data);
    if raise {
        // Emits the view itself, marked raised.
        raise_ready_check_panel(app, "自動接受沒開，用戶端會藏起來；請在 ARAMPilot 接受或拒絕");
    } else {
        let _ = app.emit("client-ready-check", &view);
    }
    queue
}

/// The phase left the ready check without a closing ready-check event.
fn end_ready_check_panel(app: &tauri::AppHandle) {
    if !client_panel::is_active() {
        return;
    }
    client_panel::clear();
    let _ = app.emit("client-ready-check", client_panel::current());
}

/// Handle ReadyCheck events directly in the Rust backend so minimizing to the system
/// tray never suffers from WebView2 background timer throttling.
async fn handle_ready_check_event(
    data: &serde_json::Value,
    app_handle: &tauri::AppHandle,
    lcu: &SharedLcu,
    config_lock: &SharedConfig,
    rc_tracker_lock: &Arc<tokio::sync::Mutex<ReadyCheckTracker>>,
    // The caller's queue lookup for this phase; `None` fetches it here.
    known_queue: Option<modes::QueueInfo>,
) {
    let state = data.get("state").and_then(|v| v.as_str()).unwrap_or("");
    let player_response = data
        .get("playerResponse")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    if !(state == "InProgress" && player_response == "None") {
        let mut rc = rc_tracker_lock.lock().await;
        rc.timer_running = false;
        rc.generation = rc.generation.wrapping_add(1);
        if state != "InProgress" {
            rc.accepted_this_phase = false;
        }
        return;
    }

    let cfg = config_lock.read().await.clone();
    if !(cfg.master_enabled && cfg.auto_accept) {
        return;
    }

    let my_gen = {
        let mut rc = rc_tracker_lock.lock().await;
        if rc.accepted_this_phase || rc.timer_running {
            return;
        }
        rc.timer_running = true;
        rc.generation = rc.generation.wrapping_add(1);
        rc.generation
    };

    // Check mode eligibility up-front so Practice Tool / Summoner's Rift never logs "準備自動接受".
    let check_started = Instant::now();
    let queue = match known_queue {
        Some(q) => q,
        None => lcu.fetch_current_queue().await,
    };
    let kind = queue.kind();
    let cfg = config_lock.read().await.clone();
    if !(cfg.master_enabled && cfg.auto_accept) {
        let mut rc = rc_tracker_lock.lock().await;
        if rc.generation == my_gen {
            rc.timer_running = false;
        }
        return;
    }
    if !modes::feature_allows(&cfg, modes::Feature::AutoAccept, kind) {
        {
            let mut rc = rc_tracker_lock.lock().await;
            if rc.generation != my_gen {
                return;
            }
            // An incomplete queue snapshot can become usable on the next ready-check event.
            rc.accepted_this_phase = kind != modes::QueueKind::Unknown;
            rc.timer_running = false;
        }
        let queue_desc = queue
            .id
            .map(|q| {
                if q > 0 {
                    format!("（queue {}）", q)
                } else {
                    "（非大亂鬥／自訂或練習工具）".to_string()
                }
            })
            .unwrap_or_default();
        let _ = app_handle.emit(
            "lcu-log",
            serde_json::json!({
                "kind": "skip",
                "title": "略過自動接受對戰",
                "reason": format!("目前模式為 {}{}，未列入生效模式", kind.label(), queue_desc),
            }),
        );
        return;
    }

    let configured_delay = cfg.accept_delay_sec.max(0.0);
    // In LCU `/lol-matchmaking/v1/ready-check`, `timer` counts UP from 0.0 to 12.0 seconds elapsed.
    let elapsed_timer_sec = data.get("timer").and_then(|v| v.as_f64());
    let safe_delay = match elapsed_timer_sec {
        Some(elapsed) if elapsed >= 0.0 => configured_delay.min((10.5 - elapsed).max(0.0)),
        _ => configured_delay,
    };
    // Subtract the time already spent querying queue_id so total latency matches configured_delay.
    let remaining_sleep = (safe_delay - check_started.elapsed().as_secs_f64()).max(0.0);

    let _ = app_handle.emit(
        "lcu-log",
        serde_json::json!({
            "kind": "act",
            "title": "偵測到對戰確認！準備自動接受",
            "reason": format!("延遲 {:.1} 秒發送", safe_delay),
        }),
    );

    let app_h = app_handle.clone();
    let lcu_clone = Arc::clone(lcu);
    let config_clone = Arc::clone(config_lock);
    let rc_clone = Arc::clone(rc_tracker_lock);

    tauri::async_runtime::spawn(async move {
        if remaining_sleep > 0.0 {
            tokio::time::sleep(std::time::Duration::from_secs_f64(remaining_sleep)).await;
        }

        {
            let rc = rc_clone.lock().await;
            if rc.generation != my_gen || rc.accepted_this_phase {
                return;
            }
        }

        // If the client already moved past ReadyCheck (e.g. instant 1-player custom lobby transition),
        // silently stop instead of firing a stale POST that returns HTTP 500.
        if remaining_sleep > 0.0
            && lcu_clone.fetch_gameflow_phase().await.as_deref() != Some("ReadyCheck")
        {
            let mut rc = rc_clone.lock().await;
            if rc.generation == my_gen {
                rc.timer_running = false;
            }
            return;
        }

        let queue = if remaining_sleep > 0.0 {
            lcu_clone.fetch_current_queue().await
        } else {
            queue
        };
        let kind = queue.kind();
        {
            let cfg = config_clone.read().await;
            let mut rc = rc_clone.lock().await;
            if rc.generation != my_gen || rc.accepted_this_phase {
                return;
            }
            rc.timer_running = false;
            if !(cfg.master_enabled && cfg.auto_accept
                && modes::feature_allows(&cfg, modes::Feature::AutoAccept, kind)) {
                return;
            }
            rc.accepted_this_phase = true;
        }

        match lcu_clone.accept_ready_check().await {
            Ok(()) => {
                // The sound plays here even with the window closed to the tray;
                // the page only adds the desktop notification.
                if config_clone.read().await.accept_notify != "mute" {
                    sound::play_alert();
                }
                let _ = app_h.emit(
                    "lcu-log",
                    serde_json::json!({
                        "kind": "act",
                        "title": "已自動接受對戰",
                        "reason": "POST /lol-matchmaking/v1/ready-check/accept",
                    }),
                );
                let _ = app_h.emit("lcu-ready-accepted", ());
            }
            Err(e) => {
                // If ReadyCheck already transitioned to ChampSelect while our POST was in flight,
                // ignore the benign 500 error.
                if lcu_clone.fetch_gameflow_phase().await.as_deref() != Some("ReadyCheck") {
                    return;
                }
                let mut rc = rc_clone.lock().await;
                rc.accepted_this_phase = false;
                drop(rc);
                let _ = app_h.emit(
                    "lcu-log",
                    serde_json::json!({
                        "kind": "err",
                        "title": "自動接受對戰失敗",
                        "reason": e,
                    }),
                );
                // The client may be hidden: the player answers in the app.
                if config_clone.read().await.hide_client_window && minimize::hide_supported() {
                    raise_ready_check_panel(&app_h, "自動接受失敗，請在 ARAMPilot 接受或拒絕");
                }
            }
        }
    });
}

/// Milliseconds since the Unix epoch, or `0` if the system clock is before it.
fn now_epoch_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Total and remaining phase milliseconds, adjusted from the LCU snapshot
/// to the supplied time.
fn phase_times_ms(data: &serde_json::Value, now_ms: i64) -> Option<(i64, i64)> {
    let timer = data.get("timer")?;
    let total_ms = timer
        .get("totalTimeInPhase")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    if total_ms <= 0 {
        return None;
    }
    let adjusted_ms = timer
        .get("adjustedTimeLeftInPhase")
        .and_then(|v| v.as_i64())?;

    let mut left_ms = adjusted_ms;
    if let Some(snapshot_ms) = timer.get("internalNowInEpochMs").and_then(|v| v.as_i64()) {
        let elapsed_ms = now_ms - snapshot_ms;
        if elapsed_ms > 0 {
            left_ms = (adjusted_ms - elapsed_ms).max(0);
        }
    }

    Some((total_ms, left_ms))
}

/// Remaining whole seconds. The fallback only applies to an unusable payload.
fn remaining_phase_secs(data: &serde_json::Value, now_ms: i64) -> Option<i32> {
    let (_, left_ms) = phase_times_ms(data, now_ms)?;
    Some((left_ms / 1000) as i32)
}

/// Milliseconds already spent in the current champ-select phase.
///
/// Riot's champ select runs in two phases: a 15s "reveal" phase (`BAN_PICK`) where
/// the offered cards are shown, and a 45s "finalization" phase where everybody
/// finishes their loadout. The bench becomes swappable for teammates 3 seconds
/// into the finalization phase, and a player's own unselected cards become
/// swappable 3 seconds after their own initial selection.
fn phase_elapsed_ms(data: &serde_json::Value, now_ms: i64) -> Option<i64> {
    let (total_ms, left_ms) = phase_times_ms(data, now_ms)?;
    Some(total_ms - left_ms)
}

/// The current champ-select phase name (`BAN_PICK` = reveal, `FINALIZATION` = 45s phase).
fn champ_select_phase(data: &serde_json::Value) -> &str {
    data.get("timer")
        .and_then(|t| t.get("phase"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
}

/// True when our pending pick action is still open and the player has not picked
/// a champion (or still holds the champion we saw before the delay) themselves.
fn is_card_pick_still_pending(
    session: &serde_json::Value,
    action_id: i64,
    local_cell_id: i64,
    initial_my_champ_id: i32,
) -> bool {
    let action_completed = session
        .get("actions")
        .and_then(|v| v.as_array())
        .map(|groups| {
            groups
                .iter()
                .filter_map(|g| g.as_array())
                .flatten()
                .any(|action| {
                    action.get("id").and_then(|v| v.as_i64()) == Some(action_id)
                        && action
                            .get("completed")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                })
        })
        .unwrap_or(true);
    if action_completed {
        return false;
    }

    let current_champ_id = session
        .get("myTeam")
        .and_then(|v| v.as_array())
        .and_then(|team| {
            team.iter()
                .find(|m| m.get("cellId").and_then(|v| v.as_i64()) == Some(local_cell_id))
        })
        .and_then(|m| m.get("championId"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0) as i32;

    current_champ_id == 0 || current_champ_id == initial_my_champ_id
}

/// Fetch the friend and premade identifiers that classify trade requests.
async fn load_allied_identifiers(lcu: &SharedLcu, tr: &mut ChampSelectSessionTracker) {
    let (puuids, sids) = lcu.fetch_allied_friend_identifiers().await;
    // A single failed/empty fetch must not permanently disable friendship
    // classification: retry a few times — an empty result is usually a
    // transient LCU hiccup, not a friendless lobby. Stops after the cap.
    if !puuids.is_empty() || !sids.is_empty() || tr.allies_fetch_attempts >= 2 {
        tr.allies_loaded = true;
    } else {
        tr.allies_fetch_attempts += 1;
    }
    tr.allied_puuids = puuids;
    tr.allied_summoner_ids = sids;
}

async fn handle_champ_select_event(
    event: &lcu::LcuEvent,
    app_handle: &tauri::AppHandle,
    lcu: &SharedLcu,
    config_lock: &SharedConfig,
    tracker_lock: &Arc<tokio::sync::Mutex<ChampSelectSessionTracker>>,
) {
    if event.event_type == "Delete" {
        let mut tr = tracker_lock.lock().await;
        emit_event_timing_summary(app_handle, &tr);
        tr.reset();
        emit_champ_select_state(app_handle, &tr);
        emit_assist_clear_all(app_handle, &mut tr);
        return;
    }

    // Recorded before the master switch: remembering the own champion is
    // read-only, and the overview needs it in game with automation off.
    if let Ok(mut matches) = MATCHES.lock() {
        matches.set_select_champion(i64::from(session_my_champ_id(&event.data)));
    }

    let config = config_lock.read().await.clone();
    if !config.master_enabled {
        return;
    }

    let data = &event.data;
    let local_cell_id = data
        .get("localPlayerCellId")
        .and_then(|v| v.as_i64())
        .unwrap_or(-1);
    if local_cell_id < 0 {
        return;
    }

    // Identify my champion and current summoner spells on our cell
    let mut my_champ_id = 0;
    let mut current_client_spells: Option<(i32, i32)> = None;
    if let Some(my_team) = data.get("myTeam").and_then(|v| v.as_array()) {
        for member in my_team {
            if member.get("cellId").and_then(|v| v.as_i64()) == Some(local_cell_id) {
                my_champ_id = member
                    .get("championId")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0) as i32;
                let s1 = member
                    .get("spell1Id")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0) as i32;
                let s2 = member
                    .get("spell2Id")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0) as i32;
                if s1 > 0 && s2 > 0 {
                    current_client_spells = Some((s1, s2));
                }
                break;
            }
        }
    }

    let lock_started = Instant::now();
    let mut tr = tracker_lock.lock().await;
    tr.event_timing
        .record_lock_wait(lock_started.elapsed().as_secs_f64() * 1000.0);
    tr.local_cell_id = local_cell_id;
    let old_champ_id = tr.my_champ_id;
    tr.my_champ_id = my_champ_id;

    // Our initial selection just happened: our own unselected offer cards unlock 3s later.
    if old_champ_id == 0 && my_champ_id != 0 {
        tr.our_pick_time = Some(Instant::now());
    }

    // Detect manual champion change: the player picked a champion themselves.
    // If the change matches what the bot was trying to acquire, it is a bot swap, not a manual pick.
    tr.observe_champion_change(old_champ_id, my_champ_id);

    // Start the bench-lock clock before any of the HTTP calls below (queue
    // lookup, spell PATCH, subset list) can delay this event. Otherwise a
    // champion that just landed on the bench would be treated as if it landed
    // later, and the app would wait longer than the official 3s lock.
    update_bench_first_seen(&mut tr, data);
    // Only a friend's or premade's open request holds auto bench, so classify
    // the sender first; the fetch runs only once a request has arrived.
    let mut allies_fetched = false;
    if data.get("trades").is_some() {
        if !tr.allies_loaded && session_has_received_trade(data) {
            load_allied_identifiers(lcu, &mut tr).await;
            allies_fetched = true;
        }
        let pending = session_has_pending_ally_trade(data, &tr.allied_puuids, &tr.allied_summoner_ids);
        tr.trade_pending = pending;
    }
    if data.get("benchChampions").is_some() {
        let bench_ids = session_bench_champion_ids(data);
        if let Some(outcome) = tr.resolve_pending_bench_swap(my_champ_id, &bench_ids) {
            log_bench_swap_outcome(app_handle, &config.aram_profile, outcome);
        }
    }

    // Resolve the queue id so ARAM (450) and Mayhem (2400) use their own profile/settings,
    // and non-ARAM modes (Practice Tool, Summoner's Rift, TFT, Arena) are strictly excluded!
    // Note: custom lobbies report `queueId: -1` in `/lol-champ-select/v1/session`, so ignore
    // `<= 0` here and let `fetch_current_queue_id` inspect gameflow/lobby `gameMode` & `mapId`.
    let mut queue_id = data
        .get("queueId")
        .and_then(|v| v.as_i64())
        .filter(|&v| v > 0)
        .map(|v| v as i32);
    if queue_id.is_none() {
        queue_id = tr.current_queue_id;
    }
    if queue_id.is_none() {
        queue_id = lcu.fetch_current_queue_id().await;
    }
    tr.current_queue_id = queue_id;

    let is_mayhem = is_mayhem_queue(queue_id);
    let is_aram = is_aram_queue(queue_id);
    if !is_mayhem && !is_aram {
        tr.last_bench_verdict = Some(
            "非 ARAM／Mayhem 模式（如練習工具／召喚峽谷），已停用選角與技能自動化".to_string(),
        );
        emit_champ_select_state(app_handle, &tr);
        return;
    }
    if !modes::feature_allows(&config, modes::Feature::ChampSelect, modes::queue_kind(queue_id, false)) {
        tr.last_bench_verdict = Some("這個模式不在自動化範圍，已停用選角與技能自動化".to_string());
        emit_champ_select_state(app_handle, &tr);
        return;
    }

    // Detect if the player manually changed their summoner spells inside the LoL client.
    if tr.observe_client_spells(current_client_spells)
        && let Some((s1, s2)) = current_client_spells
    {
        // With spell memory on, a change made in the client is remembered for
        // this champion like a click on the overview chip. Custom lobbies
        // (session `queueId` -1) are often set up for others: never learn there.
        let raw_queue_id = data.get("queueId").and_then(|v| v.as_i64());
        if config.remember_champion_spells
            && my_champ_id > 0
            && is_matchmade_queue(raw_queue_id)
            && let Some(spell_id) = engine::learned_secondary_spell((s1, s2))
        {
            spawn(remember_client_spell(
                app_handle.clone(),
                Arc::clone(config_lock),
                my_champ_id,
                spell_id,
            ));
        }
        let _ = app_handle.emit(
            "lcu-log",
            serde_json::json!({
                "kind": "skip",
                "title": "偵測到手動調整召喚師技能",
                "reason": format!(
                    "玩家已手動變更為 D {} ＋ F {}，本局保留手動設定不再覆蓋",
                    engine::spell_name(s1),
                    engine::spell_name(s2)
                )
            }),
        );
    }

    // ARAM and Mayhem share ranked champions, with independent automation rules.
    let profile = &config.aram_profile;
    let settings = if is_mayhem { &config.mayhem_settings } else { &config.aram_settings };

    // Auto summoner spells: Flash on the preferred key + secondary spell
    // (per-champion memory first, mode default otherwise).
    // Never overwrite if the player manually changed spells in the client this session!
    if config.auto_summoner_spells && my_champ_id > 0 && !tr.manual_spell_override {
        // Memory off: resolve against no per-champion entries so the mode default wins.
        let memory: &[config::ChampionProfileItem] = if config.remember_champion_spells {
            profile
        } else {
            &[]
        };
        let (spell1_id, spell2_id, _secondary_id, is_custom) = engine::resolve_summoner_spells(
            my_champ_id,
            memory,
            settings,
            &config.primary_spell_key,
        );
        if tr.last_applied_spells != Some((my_champ_id, spell1_id, spell2_id)) {
            tr.last_applied_spells = Some((my_champ_id, spell1_id, spell2_id));
            tr.record_bot_spells((spell1_id, spell2_id));

            // Skip the PATCH when the client already shows exactly these spells.
            let already_set = current_client_spells == Some((spell1_id, spell2_id));

            if !already_set {
                match lcu.set_summoner_spells(spell1_id, spell2_id).await {
                    Ok(()) => {
                        let champ_name = profile
                            .iter()
                            .find(|c| c.id == my_champ_id)
                            .map(|c| c.name.clone())
                            .unwrap_or_else(|| format!("ID:{}", my_champ_id));
                        let _ = app_handle.emit(
                            "lcu-log",
                            serde_json::json!({
                                "kind": "act",
                                "title": "已自動帶上召喚師技能",
                                "reason": format!(
                                    "{} D {} ＋ F {}（{}）",
                                    champ_name,
                                    engine::spell_name(spell1_id),
                                    engine::spell_name(spell2_id),
                                    if is_custom { "英雄專屬記憶" } else { "模式預設" }
                                )
                            }),
                        );
                    }
                    Err(_) => {
                        // Retry on the next champ select event instead of giving up.
                        tr.last_applied_spells = None;
                    }
                }
            }
        }
    }

    // 0. Initial champion card selection (2~3 ARAM / Mayhem cards from /subset-champion-list)
    if !tr.card_picked {
        let mut pending_action_id: Option<i64> = None;
        if let Some(actions) = data.get("actions").and_then(|v| v.as_array()) {
            'action_groups: for group in actions {
                let Some(group_actions) = group.as_array() else {
                    continue;
                };
                for action in group_actions {
                    let actor_cell_id = action
                        .get("actorCellId")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(-1);
                    let action_type = action.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    let completed = action
                        .get("completed")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let action_id = action.get("id").and_then(|v| v.as_i64()).unwrap_or(-1);

                    if actor_cell_id == local_cell_id
                        && action_type == "pick"
                        && !completed
                        && action_id >= 0
                    {
                        pending_action_id = Some(action_id);
                        break 'action_groups;
                    }
                }
            }
        }

        // Read the 2~3 offered cards from `subsetChampionList` (if embedded) or LCU's
        // `/lol-lobby-team-builder/champ-select/v1/subset-champion-list`.
        // Never use `pickableChampionIds` (which is the player's entire owned roster).
        let mut candidate_cards: Vec<i32> = data
            .get("subsetChampionList")
            .map(lcu::parse_subset_champion_list)
            .unwrap_or_default();

        if candidate_cards.is_empty()
            && pending_action_id.is_some()
            && let Ok(fetched) = lcu.fetch_subset_champion_list().await
        {
            candidate_cards = fetched;
        }
        if !candidate_cards.is_empty() {
            tr.our_offer_cards = candidate_cards.clone();
        }

        if let Some(action_id) =
            pending_action_id.filter(|_| !candidate_cards.is_empty() && candidate_cards.len() <= 10)
        {
            let decision =
                ChampSelectRuleEngine::evaluate_cards(&candidate_cards, profile, settings);
            tr.card_picked = true;
            let _ = app_handle.emit("lcu-decision", &decision);

            match decision {
                CardDecision::Select { champ_id, reason } => {
                    // Assist mode: never pick for the player. Suggest the card and let
                    // the frontend send it back through `pick_champion_card`.
                    emit_lcu_assist(
                        app_handle,
                        &mut tr,
                        serde_json::json!({
                            "kind": "card",
                            "champ_id": champ_id,
                            "action_id": action_id,
                            "reason": reason
                        }),
                    );
                    let _ = app_handle.emit(
                        "lcu-log",
                        serde_json::json!({
                            "kind": "sys",
                            "title": "建議選擇開局英雄卡",
                            "reason": reason
                        }),
                    );

                    // Opt-in automation: with `auto_card_execute` on, the backend
                    // picks the same card itself after the delay. The suggestion
                    // above stays, so the player can still pick another card.
                    if settings.auto_card_execute {
                        let lcu_auto: SharedLcu = Arc::clone(lcu);
                        let tracker_auto: SharedTracker = Arc::clone(tracker_lock);
                        let config_auto = Arc::clone(config_lock);
                        let app_auto = app_handle.clone();
                        let delay = settings.card_select_delay_sec.max(0.0);
                        let initial_my_champ_id = my_champ_id;
                        let reason_auto = reason.clone();
                        spawn(async move {
                            if delay > 0.0 {
                                tokio::time::sleep(std::time::Duration::from_secs_f64(delay))
                                    .await;
                            }
                            let delay_done_at = Instant::now();

                            // The player may have picked manually while we were waiting.
                            match lcu_auto.fetch_champ_select_session().await {
                                Ok(session) => {
                                    if !is_card_pick_still_pending(
                                        &session,
                                        action_id,
                                        local_cell_id,
                                        initial_my_champ_id,
                                    ) {
                                        let _ = app_auto.emit(
                                            "lcu-log",
                                            serde_json::json!({
                                                "kind": "skip",
                                                "title": "略過自動選卡",
                                                "reason": "玩家已手動選角，保留手動選擇"
                                            }),
                                        );
                                        return;
                                    }
                                }
                                Err(e) => {
                                    tracker_auto.lock().await.card_picked = false;
                                    let _ = app_auto.emit(
                                        "lcu-log",
                                        serde_json::json!({
                                            "kind": "err",
                                            "title": "無法確認選角狀態，取消自動選卡",
                                            "reason": format!("{}（{}）", reason_auto, e)
                                        }),
                                    );
                                    return;
                                }
                            }

                            // The switches or the modes may have changed during the wait.
                            if let Some(why) = modes::champ_job_block(
                                &*config_auto.read().await,
                                queue_id,
                                modes::ChampJob::CardPick,
                            ) {
                                let _ = app_auto.emit(
                                    "lcu-log",
                                    serde_json::json!({
                                        "kind": "skip",
                                        "title": "略過自動選卡",
                                        "reason": why
                                    }),
                                );
                                return;
                            }
                            {
                                tracker_auto.lock().await.bot_expected_champ = Some(champ_id);
                            }
                            match lcu_auto.select_champion_card(action_id, champ_id).await {
                                Ok(()) => {
                                    emit_lcu_assist(
                                        &app_auto,
                                        &mut *tracker_auto.lock().await,
                                        serde_json::json!({ "kind": "clear", "target": "card" }),
                                    );
                                    let _ = app_auto.emit(
                                        "lcu-log",
                                        serde_json::json!({
                                            "kind": "act",
                                            "title": "已自動選擇開局英雄卡",
                                            "reason": format!(
                                                "{}（延遲結束後 {} ms 選卡完成）",
                                                reason_auto,
                                                delay_done_at.elapsed().as_millis()
                                            )
                                        }),
                                    );
                                }
                                Err(e) => {
                                    let mut tr_lock = tracker_auto.lock().await;
                                    tr_lock.card_picked = false;
                                    if tr_lock.bot_expected_champ == Some(champ_id) {
                                        tr_lock.bot_expected_champ = None;
                                    }
                                    let _ = app_auto.emit(
                                        "lcu-log",
                                        serde_json::json!({
                                            "kind": "err",
                                            "title": "開局選卡失敗",
                                            "reason": format!("{}（{}）", reason_auto, e)
                                        }),
                                    );
                                }
                            }
                        });
                    }
                }
                CardDecision::Skip { reason } => {
                    let _ = app_handle.emit(
                        "lcu-log",
                        serde_json::json!({
                            "kind": "skip",
                            "title": "略過開局選卡建議",
                            "reason": reason
                        }),
                    );
                }
            }
        }
    }

    // 1. Suggest a bench swap FIRST (prioritized over teammate trades so the
    //    player sees their own favorite before an incoming trade).
    //
    let bench_enabled = data
        .get("benchEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    // A manual overview snipe owns the bench until it lands or gives up.
    if bench_enabled && my_champ_id > 0 && !tr.bench_job.is_manual() {
        let mut bench_champs = Vec::new();
        if let Some(b_arr) = data.get("benchChampions").and_then(|v| v.as_array()) {
            for b in b_arr {
                if let Some(cid) = b.get("championId").and_then(|v| v.as_i64()) {
                    bench_champs.push(cid as i32);
                }
            }
        }

        let name_of = |id: i32| {
            profile
                .iter()
                .find(|c| c.id == id)
                .map(|c| c.name.clone())
                .unwrap_or_else(|| format!("ID:{}", id))
        };
        let bench_names = if bench_champs.is_empty() {
            "空".to_string()
        } else {
            bench_champs.iter().map(|&id| name_of(id)).collect::<Vec<_>>().join("、")
        };

        let remaining_sec = remaining_phase_secs(data, now_epoch_ms()).filter(|&s| s >= 0).unwrap_or(35);
        let decision = ChampSelectRuleEngine::evaluate_bench(
            my_champ_id,
            &tr.bench_candidates(&bench_champs),
            profile,
            settings,
            remaining_sec,
            tr.manual_bench_hold,
        );

        if let BenchDecision::Skip { reason } = &decision {
            tr.last_bench_verdict = Some(format!("略過板凳建議：{}", reason));
            // A bench skip is otherwise invisible in the log: record why the
            // rule engine declined to suggest a swap (manual hold, timing,
            // threshold, flags). Deduped per reason and throttled so event
            // bursts don't flood.
            let key = format!("{}|{}", my_champ_id, reason);
            let throttle_ok = tr
                .last_bench_skip_log_time
                .is_none_or(|t| t.elapsed().as_secs() >= 30);
            if tr.last_bench_skip_log_key.as_ref() != Some(&key) || throttle_ok {
                tr.last_bench_skip_log_key = Some(key);
                tr.last_bench_skip_log_time = Some(Instant::now());
                let _ = app_handle.emit(
                    "lcu-log",
                    serde_json::json!({
                        "kind": "skip",
                        "title": "略過板凳建議",
                        "reason": format!("{}（板凳：{}）", reason, bench_names)
                    }),
                );
            }
            // There is no suggestion any more: drop the bench assist in the UI.
            if tr.bench_suggest_target.take().is_some() {
                emit_lcu_assist(
                    app_handle,
                    &mut tr,
                    serde_json::json!({ "kind": "clear", "target": "bench" }),
                );
            }
        }

        if let BenchDecision::Swap {
            target_champ_id,
            diff,
            reason,
        } = decision
        {
            tr.last_bench_verdict = Some(format!("建議換成：{}", reason));
            // An auto swap still waiting for another champion hands the bench
            // to a higher-scoring suggestion unless it is already being sent.
            // The waited-on champion's gain is re-read from this snapshot: it
            // may have left the bench or been re-ranked since the job started.
            let hold = tr.manual_bench_hold;
            let offer = tr.bench_job.offer_auto(target_champ_id, diff, |busy| {
                if !bench_champs.contains(&busy) {
                    return None;
                }
                match ChampSelectRuleEngine::evaluate_bench(
                    my_champ_id,
                    &[busy],
                    profile,
                    settings,
                    remaining_sec,
                    hold,
                ) {
                    BenchDecision::Swap { diff, .. } => Some(diff),
                    _ => None,
                }
            });
            // By default only suggest the swap: `swap_bench_champion` sends it
            // once the player clicks. With `auto_bench_execute` on, the backend
            // sends it itself after the 3s bench lock. Emit once per suggested
            // target so event bursts do not spam the UI.
            if tr.bench_suggest_target != Some(target_champ_id) {
                tr.bench_suggest_target = Some(target_champ_id);
                // A skip after this suggestion is a new state: log it even if its
                // reason matches the last skip logged.
                tr.last_bench_skip_log_key = None;
                emit_lcu_assist(
                    app_handle,
                    &mut tr,
                    serde_json::json!({
                        "kind": "bench",
                        "champ_id": target_champ_id,
                        "reason": reason.clone()
                    }),
                );
                let _ = app_handle.emit(
                    "lcu-log",
                    serde_json::json!({
                        "kind": "sys",
                        "title": "建議換成板凳英雄",
                        "reason": format!("{}（板凳：{}）", reason, bench_names)
                    }),
                );
            }

            // Opt-in automation: send the swap ourselves, but only after the
            // local 3s bench lock has expired. Off by default, and never
            // while a manual snipe or another auto swap owns the bench, or
            // while a friend's or premade's trade waits for the player's answer.
            if settings.auto_bench_execute && offer != engine::AutoBenchOffer::Stay && tr.trade_pending {
                let key = format!("trade|{}", target_champ_id);
                if tr.last_bench_skip_log_key.as_ref() != Some(&key) {
                    tr.last_bench_skip_log_key = Some(key);
                    let _ = app_handle.emit(
                        "lcu-log",
                        serde_json::json!({
                            "kind": "skip",
                            "title": "暫停自動換板凳",
                            "reason": format!("好友或組排隊友的換角請求還沒結束，先不自動換{}", name_of(target_champ_id))
                        }),
                    );
                }
            } else if settings.auto_bench_execute && offer != engine::AutoBenchOffer::Stay {
                if let engine::AutoBenchOffer::Retarget { from: busy } = offer {
                    emit_bench_diag(
                        app_handle,
                        "改追",
                        format!(
                            "{}還沒送出，改追{}（+{}）",
                            name_of(busy),
                            name_of(target_champ_id),
                            diff
                        ),
                    );
                }
                let token = tr.start_auto_bench(target_champ_id);
                emit_champ_select_state(app_handle, &tr);
                let app_auto = app_handle.clone();
                let lcu_auto: SharedLcu = Arc::clone(lcu);
                let tracker_auto: SharedTracker = Arc::clone(tracker_lock);
                let retry_ms = config.bench_retry_interval_ms;
                let champ_name = name_of(target_champ_id);
                spawn(async move {
                    run_auto_bench_swap(
                        app_auto,
                        lcu_auto,
                        tracker_auto,
                        target_champ_id,
                        token,
                        champ_name,
                        retry_ms,
                    )
                    .await;
                });
            }
        }
    }

    // 2. Suggest a verdict for incoming trade requests from teammates
    if let Some(trades) = data.get("trades").and_then(|v| v.as_array()) {
        if !tr.allies_loaded && !allies_fetched {
            load_allied_identifiers(lcu, &mut tr).await;
        }

        for t in trades {
            let trade_id = t.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            let state = t.get("state").and_then(|v| v.as_str()).unwrap_or("");
            let cell_id = t.get("cellId").and_then(|v| v.as_i64()).unwrap_or(-1);
            if cell_id < 0 {
                continue;
            }

            let mut teammate_champ_id = 0;
            let mut teammate_puuid = String::new();
            let mut teammate_summoner_id = 0i64;
            if let Some(my_team) = data.get("myTeam").and_then(|v| v.as_array()) {
                for member in my_team {
                    if member.get("cellId").and_then(|v| v.as_i64()) == Some(cell_id) {
                        teammate_champ_id = member
                            .get("championId")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0) as i32;
                        teammate_puuid = member
                            .get("puuid")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        teammate_summoner_id = member
                            .get("summonerId")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        break;
                    }
                }
            }

            let is_friend_or_premade = (!teammate_puuid.is_empty()
                && tr.allied_puuids.contains(&teammate_puuid))
                || (teammate_summoner_id > 0
                    && tr.allied_summoner_ids.contains(&teammate_summoner_id));

            // Only process newly received trade requests ("RECEIVED").
            // Note: "AVAILABLE" means the slot is idle (no request sent yet) and must NOT be
            // treated as an incoming request or added to `processed_trade_ids`.
            let is_incoming = state == "RECEIVED";
            let is_outgoing = matches!(state, "SENT" | "PENDING" | "REQUESTED" | "OUTGOING");
            if !is_incoming {
                // If a previous trade on this slot resolved or was cancelled, allow future requests from the same cell.
                tr.processed_trade_ids.remove(&trade_id);
                tr.assists.drop_trade(trade_id);
            }

            if is_incoming && !tr.processed_trade_ids.contains(&trade_id) {
                if teammate_champ_id > 0 && my_champ_id > 0 {
                    // Observability: who asked, and how we classified them, before
                    // the rule engine decides — so a "friend" rejected like a
                    // stranger is visible in the log (detection miss vs policy).
                    let friend_label = if is_friend_or_premade { "組排/好友" } else { "路人" };
                    let _ = app_handle.emit(
                        "lcu-log",
                        serde_json::json!({
                            "kind": "sys",
                            "title": "換角請求識別",
                            "reason": format!(
                                "cell{} {} · friend_policy={}",
                                cell_id, friend_label, settings.friend_trade_policy
                            )
                        }),
                    );

                    let decision = ChampSelectRuleEngine::evaluate_trade(
                        trade_id,
                        my_champ_id,
                        teammate_champ_id,
                        profile,
                        settings,
                        is_friend_or_premade,
                    );

                    let _ = app_handle.emit("lcu-decision", &decision);

                    match decision {
                        TradeDecision::Accept {
                            trade_id, reason, ..
                        } => {
                            tr.processed_trade_ids.insert(trade_id);
                            tr.last_trade_verdict = Some(format!("建議同意換角：{}", reason));
                            // Assist mode: never accept for the player. The frontend
                            // shows the suggestion and `accept_trade_request` sends it.
                            // Remember the pair so the chat suggestion can fire once the
                            // accepted swap actually lands.
                            if config.chat_on_accept_teammate {
                                tr.swap_confirmed_chat_pending =
                                    Some((my_champ_id, teammate_champ_id));
                            }
                            emit_lcu_assist(
                                app_handle,
                                &mut tr,
                                serde_json::json!({
                                    "kind": "trade",
                                    "trade_id": trade_id,
                                    "verdict": "accept",
                                    "reason": reason
                                }),
                            );
                            let _ = app_handle.emit(
                                "lcu-log",
                                serde_json::json!({
                                    "kind": "sys",
                                    "title": "建議同意隊友換角",
                                    "reason": reason
                                }),
                            );
                        }
                        TradeDecision::Reject {
                            trade_id, reason, ..
                        } => {
                            tr.processed_trade_ids.insert(trade_id);
                            tr.last_trade_verdict = Some(format!("建議拒絕換角：{}", reason));
                            // Assist mode: only suggest; `decline_trade_request` sends it.
                            emit_lcu_assist(
                                app_handle,
                                &mut tr,
                                serde_json::json!({
                                    "kind": "trade",
                                    "trade_id": trade_id,
                                    "verdict": "reject",
                                    "reason": reason
                                }),
                            );
                            let _ = app_handle.emit(
                                "lcu-log",
                                serde_json::json!({
                                    "kind": "sys",
                                    "title": "建議拒絕隊友換角",
                                    "reason": reason
                                }),
                            );
                        }
                        TradeDecision::Skip { reason, .. } => {
                            tr.processed_trade_ids.insert(trade_id);
                            tr.last_trade_verdict = Some(format!("由你手動決定：{}", reason));
                            let _ = app_handle.emit(
                                "lcu-log",
                                serde_json::json!({
                                    "kind": "skip",
                                    "title": "隊友發起換角請求",
                                    "reason": reason
                                }),
                            );
                        }
                    }
                }
            } else if is_outgoing
                && config.chat_on_teammate_accept_mine
                && my_champ_id > 0
                && teammate_champ_id > 0
                && teammate_champ_id != my_champ_id
            {
                // Remember what a successful trade would leave us holding.
                tr.sent_trade_chat_pending = Some((my_champ_id, teammate_champ_id));
            }
        }
    }

    // 3. Suggest a friendly thank-you chat once a swap actually landed
    if my_champ_id != 0 && my_champ_id != old_champ_id {
        let mut pending_chat: Option<(i32, i32)> = None;

        if let Some((old_id, new_id)) = tr.swap_confirmed_chat_pending
            && config.chat_on_accept_teammate
            && new_id == my_champ_id
            && old_id != my_champ_id
        {
            tr.swap_confirmed_chat_pending = None;
            pending_chat = Some((old_id, new_id));
        }
        if pending_chat.is_none()
            && let Some((old_id, new_id)) = tr.sent_trade_chat_pending
            && config.chat_on_teammate_accept_mine
            && new_id == my_champ_id
            && old_id != my_champ_id
        {
            tr.sent_trade_chat_pending = None;
            pending_chat = Some((old_id, new_id));
        }

        if let Some((old_id, new_id)) = pending_chat
            && config.auto_chat_on_swap
            && !config.chat_messages.is_empty()
        {
            let msg_index = now_epoch_ms() as usize % config.chat_messages.len();
            let msg_template = &config.chat_messages[msg_index];
            let old_name = profile
                .iter()
                .find(|c| c.id == old_id)
                .map(|c| c.name.as_str())
                .unwrap_or("原本英雄");
            let new_name = profile
                .iter()
                .find(|c| c.id == new_id)
                .map(|c| c.name.as_str())
                .unwrap_or("新英雄");
            let formatted = msg_template
                .replace("{old}", old_name)
                .replace("{new}", new_name);

            // Find championSelect chat conversation
            let chat_id = data
                .get("chatDetails")
                .and_then(|v| v.get("multiUserChatId"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !chat_id.is_empty() {
                let delay = std::time::Duration::from_secs_f64(config.chat_delay_sec);
                if delay.is_zero() {
                    publish_chat_suggestion(app_handle, &mut tr, chat_id, &formatted);
                } else {
                    let app = app_handle.clone();
                    let lcu = Arc::clone(lcu);
                    let config_lock = Arc::clone(config_lock);
                    let tracker_lock = Arc::clone(tracker_lock);
                    let chat_id = chat_id.to_owned();
                    spawn(async move {
                        tokio::time::sleep(delay).await;
                        let Ok(session) = lcu.fetch_champ_select_session().await else { return };
                        let current_chat = session.pointer("/chatDetails/multiUserChatId").and_then(|v| v.as_str());
                        let still_holds_champion = session_my_champ_id(&session) == new_id;
                        let enabled = {
                            let cfg = config_lock.read().await;
                            cfg.master_enabled && cfg.auto_chat_on_swap
                        };
                        if enabled && current_chat == Some(chat_id.as_str()) && still_holds_champion {
                            let mut tr = tracker_lock.lock().await;
                            // The session may have ended while we waited for the lock.
                            if tr.my_champ_id == new_id {
                                publish_chat_suggestion(&app, &mut tr, &chat_id, &formatted);
                            }
                        }
                    });
                }
            }
        }
    }

    // Publish the backend verdicts so the overview card never guesses.
    emit_champ_select_state(app_handle, &tr);
}

fn publish_chat_suggestion(
    app: &tauri::AppHandle,
    tr: &mut ChampSelectSessionTracker,
    chat_id: &str,
    formatted: &str,
) {
    emit_lcu_assist(app, tr, serde_json::json!({
        "kind": "chat", "chat_id": chat_id, "text": formatted
    }));
    let _ = app.emit("lcu-log", serde_json::json!({
        "kind": "sys", "title": "建議發送選角室訊息", "reason": formatted
    }));
}

#[cfg(test)]
mod tests {
    use super::{
        champ_select_ui_state, ChampSelectSessionTracker, SaveConfigError, append_line_rotating, lcu_log_fields, local_date_time, match_step, session_game_id, write_exec_log, MatchStep, champ_select_phase, is_card_pick_still_pending,
        phase_elapsed_ms, remaining_phase_secs,
        build_current_match, guide_names, session_my_champ_id, session_own_champion, CurrentMatch,
        validate_trade_chat_text, resync_plan, ResyncPlan, name_secrets, is_redactable, data_folder, collect_diagnostics_secrets, AppConfig,
    };
    use crate::config;
    use crate::match_history::MatchCollector;
    use serde_json::json;

    #[test]
    fn test_ui_state_carries_suggestions_until_they_are_cleared() {
        let card = json!({ "kind": "card", "champ_id": 22, "action_id": 7, "reason": "r" });
        let chat = json!({ "kind": "chat", "chat_id": "c1", "text": "thanks" });
        let trade = json!({ "kind": "trade", "trade_id": 9, "verdict": "accept", "reason": "r" });
        let mut tr = ChampSelectSessionTracker::default();
        for payload in [&card, &chat, &trade] {
            tr.assists.note(payload);
        }
        assert_eq!(champ_select_ui_state(&tr).assists, vec![card.clone(), chat.clone(), trade]);

        // A newer suggestion replaces its own kind only.
        let card2 = json!({ "kind": "card", "champ_id": 1, "action_id": 7, "reason": "r" });
        tr.assists.note(&card2);
        tr.assists.drop_trade(9);
        assert_eq!(champ_select_ui_state(&tr).assists, vec![card2.clone(), chat]);

        tr.assists.note(&json!({ "kind": "clear", "target": "chat" }));
        assert_eq!(champ_select_ui_state(&tr).assists, vec![card2]);

        // The next champ select starts without them.
        tr.reset();
        assert!(champ_select_ui_state(&tr).assists.is_empty());
    }

    #[test]
    fn test_diagnostics_masks_names_but_not_bare_tags() {
        let secrets: Vec<String> = name_secrets("小明#ARAM").into_iter().filter(|s| is_redactable(s)).collect();
        assert_eq!(secrets, vec!["小明#ARAM".to_string(), "小明".to_string()]);
        let (out, _) = crate::health::redact("ARAMPilot 已按讚 小明#ARAM 與 小明", &secrets);
        assert_eq!(out, "ARAMPilot 已按讚 [已遮罩] 與 [已遮罩]");
        assert!(!is_redactable("1543"), "short numeric tags stay");
        assert!(is_redactable("12345678"), "summoner ids are masked");
    }

    #[test]
    fn test_diagnostics_masks_old_log_names_with_client_offline() {
        use crate::match_history::{GameDetail, MatchRecord, MatchResult, PlayerStats};
        let player = |name: &str, is_me: bool| PlayerStats {
            team_id: 100, win: true, is_me, name: name.to_string(), champion_id: 1, level: 18,
            kills: 0, deaths: 0, assists: 0, damage_to_champions: 0, damage_taken: 0, healing: 0,
            cc_sec: 0, gold: 0, items: vec![], augments: vec![], spells: vec![],
            puuid: String::new(), summoner_id: 0, game_name: String::new(), tag_line: String::new(),
        };
        // Only the main account has a detailed game; the alt account never got one.
        let records = vec![MatchRecord {
            game_id: Some(1), date: "2026-11-30".into(), time: "20:00:00".into(), queue_id: Some(450),
            champion_id: Some(1), puuid: None, result: MatchResult::Win, actions: vec![], log: vec![],
            detail: Some(GameDetail { version: 2, duration_sec: 1, players: vec![player("主帳號#TW2", true), player("路人甲#TW2", false)] }),
            ranking_save: None,
        }];
        let log = [
            json!({"kind": "sys", "title": "目前帳號", "reason": "分身 帳號#jp1"}),
            json!({"kind": "act", "title": "已自動接受組隊邀請", "reason": "好友 小美#4321 的邀請：POST /lol-lobby/v2/received-invitations/{id}/accept"}),
            json!({"kind": "sys", "title": "帳號設定已切換", "reason": "目前帳號：舊分身#tw2"}),
            json!({"kind": "act", "title": "已自動按讚組排隊友", "reason": "按讚 好友 小美 與 分身 帳號"}),
            json!({"kind": "sys", "title": "遊戲流程階段變更：Lobby", "reason": "ARAMPilot ARAM #3 場"}),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("
");
        // Client closed: no current account and no friend list.
        let secrets = collect_diagnostics_secrets(&AppConfig::default(), None, None, &records, &log);
        let (out, _) = crate::health::redact(&log, &secrets);
        for name in ["分身 帳號", "小美", "4321", "舊分身", "#jp1", "主帳號", "路人甲"] {
            assert!(!out.contains(name), "{name} left in {out}");
        }
        assert!(out.contains("ARAMPilot ARAM #3 場"), "ordinary text stays: {out}");
        assert!(out.contains("/lol-lobby/v2/received-invitations/{id}/accept"));
    }

    #[test]
    fn test_diagnostics_masks_player_ids_from_match_details() {
        use crate::match_history::{MatchRecord, MatchResult, parse_game_detail};
        let game = json!({
            "gameDuration": 1,
            "participants": [{"participantId": 1}, {"participantId": 2}],
            "participantIdentities": [
                {"participantId": 1, "player": {"puuid": "short-puuid-1", "summonerId": 2987654321i64, "gameName": "路人", "tagLine": "TW2"}},
                {"participantId": 2, "player": {"puuid": "", "summonerId": 1001}},
            ],
        });
        let records = vec![MatchRecord {
            game_id: Some(1), date: "2026-11-30".into(), time: "20:00:00".into(), queue_id: Some(450),
            champion_id: None, puuid: None, result: MatchResult::Win, actions: vec![], log: vec![],
            detail: parse_game_detail(&game, "", &Default::default()), ranking_save: None,
        }];
        let secrets = collect_diagnostics_secrets(&AppConfig::default(), None, None, &records, "");
        let (out, _) = crate::health::redact("a short-puuid-1 b 2987654321 c 1001 d", &secrets);
        assert!(!out.contains("short-puuid-1") && !out.contains("2987654321"), "{out}");
        assert!(out.contains("c 1001 d"), "short numbers stay readable: {out}");
        assert!(secrets.iter().all(|s| !s.is_empty()));
    }

    #[test]
    fn test_open_folder_accepts_only_known_kinds() {
        assert!(data_folder("backups").is_some_and(|p| p.ends_with("backups")));
        assert!(data_folder("data").is_some());
        assert!(data_folder("..").is_none());
        assert!(data_folder("C:\\Windows").is_none());
    }

    #[test]
    fn test_save_config_error_serializes_kind_and_message() {
        let refused = serde_json::to_value(SaveConfigError::LoadRefused {
            message: config::LOAD_FAILED_SAVE_REFUSED.to_string(),
        })
        .unwrap();
        assert_eq!(refused["kind"], "loadRefused");
        assert_eq!(refused["message"], config::LOAD_FAILED_SAVE_REFUSED);

        let failed = serde_json::to_value(SaveConfigError::WriteFailed {
            message: "access denied".to_string(),
        })
        .unwrap();
        assert_eq!(failed["kind"], "writeFailed");
        assert_eq!(failed["message"], "access denied");
    }

    #[test]
    fn test_exec_log_line_carries_date_and_time() {
        let dir = std::env::temp_dir().join(format!("lolafk-backendlog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("exec-log.jsonl");
        let (date, time) = local_date_time();
        write_exec_log(&path, &date, &time, "act", "已自動換成板凳英雄", "測試").unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let line: serde_json::Value = serde_json::from_str(text.trim()).unwrap();
        assert_eq!(line["kind"], "act");
        assert_eq!(line["title"], "已自動換成板凳英雄");
        assert_eq!(line["reason"], "測試");
        let date = line["date"].as_str().unwrap();
        assert!(regex::Regex::new(r"^20\d{2}-\d{2}-\d{2}$").unwrap().is_match(date), "{date}");
        let time = line["time"].as_str().unwrap();
        assert!(regex::Regex::new(r"^\d{2}:\d{2}:\d{2}$").unwrap().is_match(time), "{time}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_resync_replays_a_phase_missed_while_the_event_stream_was_down() {
        // Dropped in champ select, back once the game runs: the phase handler
        // must run (game id, ff reminder) like a normal phase event.
        assert_eq!(
            resync_plan(Some("ChampSelect"), "InProgress"),
            ResyncPlan { mark_started: false, replay_phase: true }
        );
        // The game also ended during the drop: mark the record as played first,
        // then run the post-game automations (honor, play-again, queue).
        for now in ["WaitingForStats", "PreEndOfGame", "EndOfGame"] {
            assert_eq!(
                resync_plan(Some("ChampSelect"), now),
                ResyncPlan { mark_started: true, replay_phase: true },
                "{now}"
            );
        }
        assert_eq!(
            resync_plan(Some("InProgress"), "EndOfGame"),
            ResyncPlan { mark_started: false, replay_phase: true }
        );
        // Same phase as the one already handled: nothing is replayed, so honor,
        // play-again and the record are not touched twice.
        for phase in ["ChampSelect", "InProgress", "EndOfGame", "Lobby"] {
            assert_eq!(
                resync_plan(Some(phase), phase),
                ResyncPlan { mark_started: false, replay_phase: false },
                "{phase}"
            );
        }
        assert_eq!(
            resync_plan(None, "Lobby"),
            ResyncPlan { mark_started: false, replay_phase: true }
        );
    }

    #[test]
    fn test_match_step_closes_on_lobby_and_keeps_post_game_screens() {
        assert_eq!(match_step("ChampSelect"), MatchStep::Open);
        assert_eq!(match_step("GameStart"), MatchStep::Started);
        assert_eq!(match_step("InProgress"), MatchStep::Started);
        assert_eq!(match_step("PreEndOfGame"), MatchStep::Keep);
        for phase in ["EndOfGame", "Lobby", "None", "Matchmaking", "ReadyCheck"] {
            assert_eq!(match_step(phase), MatchStep::Close, "{phase}");
        }
    }

    #[test]
    fn test_session_game_id_ignores_zero_and_missing() {
        assert_eq!(session_game_id(&serde_json::json!({"gameData": {"gameId": 123}})), Some(123));
        assert_eq!(session_game_id(&serde_json::json!({"gameData": {"gameId": 0}})), None);
        assert_eq!(session_game_id(&serde_json::json!({})), None);
    }

    #[test]
    fn test_session_own_champion_matches_puuid_in_any_list() {
        let teams = json!({"gameData": {
            "teamOne": [{"puuid": "a", "championId": 103}],
            "teamTwo": [{"puuid": "b", "championId": 64}, {"puuid": "me", "championId": 222}],
        }});
        assert_eq!(session_own_champion(&teams, "me"), 222);
        let selections = json!({"gameData": {
            "playerChampionSelections": [{"puuid": "a", "championId": 1}, {"puuid": "me", "championId": 99}],
            "teamOne": [], "teamTwo": [],
        }});
        assert_eq!(session_own_champion(&selections, "me"), 99);
        // A list that does not know the champion yet must not hide one that does.
        let partial = json!({"gameData": {
            "playerChampionSelections": [{"puuid": "me", "championId": 0}],
            "teamOne": [{"puuid": "me", "championId": 99}],
        }});
        assert_eq!(session_own_champion(&partial, "me"), 99);
    }

    #[test]
    fn test_session_own_champion_is_zero_when_unknown() {
        let hidden = json!({"gameData": {"teamOne": [{"puuid": "", "championId": 5}, {"championId": 6}], "teamTwo": null}});
        for puuid in ["me", ""] {
            assert_eq!(session_own_champion(&hidden, puuid), 0);
            assert_eq!(session_own_champion(&json!({}), puuid), 0);
        }
        assert_eq!(session_own_champion(&json!({"gameData": {"teamOne": [{"puuid": "me", "championId": -1}]}}), "me"), 0);
    }

    #[test]
    fn test_current_match_prefers_the_record_and_fills_gaps_from_the_session() {
        let session = json!({"gameData": {
            "gameId": 42, "queue": {"id": 2400, "gameMode": "KIWI"}, "teamOne": [{"puuid": "me", "championId": 222}],
        }});
        // Started mid-game: nothing recorded.
        let from_session = CurrentMatch { champion_id: 222, queue_id: Some(2400), game_id: Some(42) };
        assert_eq!(build_current_match(None, Some(&session), Some("me")), from_session);

        let mut matches = MatchCollector::new();
        matches.start("2026-12-31", "20:00:00", Some(2400));
        assert_eq!(build_current_match(matches.current(), Some(&session), Some("me")), from_session);
        matches.set_select_champion(99);
        matches.mark_game_started(Some(7));
        let recorded = build_current_match(matches.current(), Some(&session), Some("me"));
        assert_eq!(recorded, CurrentMatch { champion_id: 99, queue_id: Some(2400), game_id: Some(7) });
        assert_eq!(
            serde_json::to_value(recorded).unwrap(),
            json!({"championId": 99, "queueId": 2400, "gameId": 7})
        );

        assert_eq!(
            build_current_match(None, None, None),
            CurrentMatch { champion_id: 0, queue_id: None, game_id: None }
        );
    }

    #[test]
    fn test_own_champion_is_recorded_before_the_master_switch() {
        // The handler needs a running app, so pin the order in its source.
        let source = include_str!("lib.rs");
        let handler = &source[source.find("async fn handle_champ_select_event(").unwrap()..];
        let record = handler.find("set_select_champion(").unwrap();
        assert!(record < handler.find("master_enabled").unwrap());

        let session = json!({"localPlayerCellId": 1, "myTeam": [{"cellId": 0, "championId": 5}, {"cellId": 1, "championId": 222}]});
        let mut matches = MatchCollector::new();
        matches.start("2026-12-31", "20:00:00", Some(2400));
        matches.set_select_champion(i64::from(session_my_champ_id(&session)));
        assert_eq!(matches.current().unwrap().champion_id, Some(222));
    }

    #[test]
    fn test_guide_names_skip_unknown_and_blank_entries() {
        let data = crate::game_data::GameData {
            augments: crate::game_data::parse_augments(&json!([
                {"id": 1048, "nameTRA": "寶石手套", "rarity": "kPrismatic"}, {"id": 3176, "nameTRA": "   "}
            ])),
            items: crate::game_data::parse_items(&json!([{"id": 3031, "name": "無盡之刃"}])),
            version: String::new(),
        };
        let names = guide_names(&data, &[1048, 3176, 9], &[3031, 1]);
        assert_eq!(names.augments, [(1048, "寶石手套".to_string())].into());
        assert_eq!(names.items, [(3031, "無盡之刃".to_string())].into());
    }

    #[test]
    fn test_lcu_log_fields_needs_kind_and_title() {
        assert_eq!(
            lcu_log_fields(r#"{"kind":"sys","title":"t"}"#),
            Some(("sys".into(), "t".into(), String::new()))
        );
        assert_eq!(lcu_log_fields(r#"{"title":"t"}"#), None);
        assert_eq!(lcu_log_fields("not json"), None);
    }

    #[test]
    fn concurrent_exec_log_appends_keep_every_row_intact() {
        let path = std::env::temp_dir().join(format!("arampilot-concurrent-{}.jsonl", std::process::id()));
        let _ = std::fs::remove_file(&path);
        std::thread::scope(|scope| {
            for worker in 0..8 {
                let path = &path;
                scope.spawn(move || {
                    for i in 0..50 {
                        append_line_rotating(path, &format!("[{worker},{i}]"), u64::MAX).unwrap();
                    }
                });
            }
        });
        let text = std::fs::read_to_string(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        let rows: std::collections::HashSet<[u32; 2]> = text.lines()
            .map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(rows.len(), 400);
    }

    #[test]
    fn test_exec_log_rotates_past_size_limit() {
        let dir = std::env::temp_dir().join(format!("lolafk-execlog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("exec-log.jsonl");
        append_line_rotating(&path, "aaaaaaaaaa", 16).unwrap();
        append_line_rotating(&path, "bbbbbbbbbb", 16).unwrap();
        // 22 bytes now >= 16: the next append rotates first.
        append_line_rotating(&path, "cccccccccc", 16).unwrap();
        let rotated = std::fs::read_to_string(dir.join("exec-log.1.jsonl")).unwrap();
        let current = std::fs::read_to_string(&path).unwrap();
        assert_eq!(rotated.lines().collect::<Vec<_>>(), vec!["aaaaaaaaaa", "bbbbbbbbbb"]);
        assert_eq!(current.lines().collect::<Vec<_>>(), vec!["cccccccccc"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_phase_elapsed_ms_counts_from_phase_start() {
        let snapshot_ms = 1_000_000;
        // 45s phase, 40s remaining => 5s elapsed
        let data = json!({
            "timer": {
                "phase": "FINALIZATION",
                "totalTimeInPhase": 45000,
                "adjustedTimeLeftInPhase": 40000,
                "internalNowInEpochMs": snapshot_ms
            }
        });
        assert_eq!(phase_elapsed_ms(&data, snapshot_ms - 1), Some(5_000));
        assert_eq!(phase_elapsed_ms(&data, snapshot_ms), Some(5_000));
        assert_eq!(phase_elapsed_ms(&data, snapshot_ms + 1), Some(5_001));
        assert_eq!(phase_elapsed_ms(&data, snapshot_ms + 40_001), Some(45_000));
    }

    #[test]
    fn test_champ_select_phase_detection() {
        let finalization = json!({
            "timer": { "phase": "FINALIZATION", "totalTimeInPhase": 45000, "adjustedTimeLeftInPhase": 30000 }
        });
        assert_eq!(champ_select_phase(&finalization), "FINALIZATION");

        let reveal = json!({
            "timer": { "phase": "BAN_PICK", "totalTimeInPhase": 15000, "adjustedTimeLeftInPhase": 12000 }
        });
        assert_eq!(champ_select_phase(&reveal), "BAN_PICK");
    }

    #[test]
    fn test_parse_ff_time_mm_ss() {
        assert_eq!(crate::config::parse_ff_time("08:00"), 480.0);
        assert_eq!(crate::config::parse_ff_time("05:30"), 330.0);
        assert_eq!(crate::config::parse_ff_time(""), 480.0);
        assert_eq!(crate::config::parse_ff_time("not-a-time"), 480.0);
        assert_eq!(crate::config::parse_ff_time("08:00:00"), 480.0);
    }

    #[test]
    fn test_remaining_phase_secs_subtracts_elapsed_time() {
        let now_ms = 1_000_000;
        let data = json!({
            "timer": {
                "adjustedTimeLeftInPhase": 35000,
                "totalTimeInPhase": 30000,
                "internalNowInEpochMs": now_ms - 2000
            }
        });

        assert_eq!(remaining_phase_secs(&data, now_ms), Some(33));
        assert_eq!(remaining_phase_secs(&data, now_ms + 1), Some(32));
    }

    #[test]
    fn test_remaining_phase_secs_falls_back_only_when_unusable() {
        assert_eq!(remaining_phase_secs(&json!({}), 0), None);
        assert_eq!(
            remaining_phase_secs(&json!({
                "timer": { "adjustedTimeLeftInPhase": 5000, "totalTimeInPhase": 0 }
            }), 0),
            None
        );

        // 0 seconds is a real value and must not become the 35s fallback.
        let zero_left = json!({
            "timer": { "adjustedTimeLeftInPhase": 0, "totalTimeInPhase": 30000 }
        });
        assert_eq!(
            remaining_phase_secs(&zero_left, 0).filter(|&s| s >= 0),
            Some(0)
        );
    }

    #[test]
    fn test_is_card_pick_still_pending() {
        let session = json!({
            "actions": [[{ "id": 7, "completed": false }]],
            "myTeam": [{ "cellId": 2, "championId": 0 }]
        });
        assert!(is_card_pick_still_pending(&session, 7, 2, 0));

        // Player picked manually while we were sleeping.
        let manual_pick = json!({
            "actions": [[{ "id": 7, "completed": false }]],
            "myTeam": [{ "cellId": 2, "championId": 103 }]
        });
        assert!(!is_card_pick_still_pending(&manual_pick, 7, 2, 0));

        // Action already completed (e.g. by us or the client).
        let completed = json!({
            "actions": [[{ "id": 7, "completed": true }]],
            "myTeam": [{ "cellId": 2, "championId": 0 }]
        });
        assert!(!is_card_pick_still_pending(&completed, 7, 2, 0));

        // Session without action data is treated as not pending.
        assert!(!is_card_pick_still_pending(&json!({}), 7, 2, 0));
    }

    #[test]
    fn test_validate_trade_chat_text() {
        assert!(validate_trade_chat_text("謝啦！{new} 交給我").is_ok());
        assert!(validate_trade_chat_text("   ").is_err());
        assert!(validate_trade_chat_text("").is_err());
        // 200 characters pass, 201 do not.
        assert!(validate_trade_chat_text(&"字".repeat(200)).is_ok());
        assert!(validate_trade_chat_text(&"字".repeat(201)).is_err());
    }

    /// The window is usually gone when the tray is used, so nothing else would
    /// arm (or stop) the reminder for the game that is already running.
    #[tokio::test]
    async fn test_tray_reminder_toggle_applies_to_the_running_game() {
        let session = serde_json::json!({ "gameData": { "queue": { "id": 450, "gameMode": "ARAM", "mapId": 12 } } });
        let lcu = std::sync::Arc::new(
            crate::lcu::mock_client(vec![("/lol-gameflow/v1/session", session.to_string().into_bytes())]).await,
        );
        let poller = std::sync::Arc::new(crate::livegame::LiveGamePoller::new());
        let config: super::SharedConfig = std::sync::Arc::new(tokio::sync::RwLock::new(AppConfig::default()));
        super::set_last_phase(Some("InProgress"));

        for on in [true, false] {
            let toggled = super::apply_tray_toggle(&config, &lcu, &poller, "toggle_ff").await.unwrap();
            assert_eq!((toggled.enabled, toggled.saved), (on, Ok(())));
            for _ in 0..100 {
                if poller.is_polling() == on {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            assert_eq!(poller.is_polling(), on, "reminder switched to {on} during the game");
        }
        super::set_last_phase(None);
    }
}
