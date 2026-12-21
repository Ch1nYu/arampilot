use crate::client_window::{self, ShowAs, WindowEvent, WindowEventKind};
use crate::config::AppConfig;
use crate::modes::{self, Feature, QueueKind};
use std::future::{Future, pending};
use std::pin::Pin;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, async_runtime::spawn};
use tokio::{
    sync::{broadcast::error::RecvError, mpsc},
    time::{Instant, sleep, sleep_until},
};

use super::{SharedConfig, SharedLcu, lcu};

const SETTLE: Duration = Duration::from_millis(200);
/// A window restore this close to a `ShowMain` is the client showing itself;
/// any other restore is the player opening it. Also how long a `ShowMain`
/// arms the hide of the window it is about to show.
const SHOW_MAIN_PAIRING: Duration = Duration::from_millis(1500);
/// `ShowMain` requests acted on per phase: the client may show itself again
/// after the first minimize, but a request loop never runs away.
const MAX_SHOWS_PER_PHASE: u8 = 2;
/// How long the client gets to take a hide before the app minimizes instead.
const HIDE_CHECK: Duration = Duration::from_millis(400);

/// The WinEvent hooks are installed, so the client can be hidden.
static HOOK_READY: AtomicBool = AtomicBool::new(false);
/// The player opened the client with the app's button this game.
static PLAYER_HOLD: AtomicBool = AtomicBool::new(false);
/// The app raised its manual accept panel for this ready check.
static PANEL_SHOWN: AtomicBool = AtomicBool::new(false);
static PANEL_SIGNAL: OnceLock<mpsc::UnboundedSender<()>> = OnceLock::new();

/// Whether 藏起客戶端 can work here (Windows, hooks installed).
pub fn hide_supported() -> bool {
    HOOK_READY.load(Ordering::SeqCst)
}

/// The manual accept panel is on screen: the ready check may now be hidden.
pub fn note_panel_shown() {
    PANEL_SHOWN.store(true, Ordering::SeqCst);
    if let Some(tx) = PANEL_SIGNAL.get() {
        let _ = tx.send(());
    }
}

/// Client window history of one game (ready check through champ select).
#[derive(Default)]
struct Flow {
    show_mains: Vec<std::time::Instant>,
    restores: Vec<std::time::Instant>,
    hold_logged: bool,
}

impl Flow {
    /// A new game: forget the last one, but keep what happened just now (a
    /// `ShowMain` from the lobby can precede the phase update).
    fn reset(&mut self, now: std::time::Instant) {
        let recent = |t: &std::time::Instant| now.saturating_duration_since(*t) < SHOW_MAIN_PAIRING;
        self.show_mains.retain(recent);
        self.restores.retain(recent);
        self.hold_logged = false;
    }

    fn push(list: &mut Vec<std::time::Instant>, at: std::time::Instant) {
        if list.len() >= 32 {
            list.remove(0);
        }
        list.push(at);
    }

    /// The player opened the client this game: a restore no `ShowMain` explains.
    /// Manual protection then keeps the client as they left it until the next game.
    fn opened_by_player(&self) -> bool {
        self.restores.iter().any(|r| {
            self.show_mains.iter().all(|s| {
                r.saturating_duration_since(*s).max(s.saturating_duration_since(*r)) > SHOW_MAIN_PAIRING
            })
        })
    }

    /// Manual protection from a restore, or the app's 打開客戶端 button.
    fn held(&self) -> bool {
        self.opened_by_player() || PLAYER_HOLD.load(Ordering::SeqCst)
    }
}

/// A ready check, or champ select without one (custom games), starts a game.
fn starts_new_flow(previous: Option<Feature>, next: Option<Feature>) -> bool {
    match next {
        Some(Feature::AcceptMinimize) => true,
        Some(_) => previous.is_none(),
        None => false,
    }
}

/// What a `ShowMain` in this gameflow phase would be hidden for. The ready
/// check's `ShowMain` arrives just before the phase leaves Matchmaking.
fn hide_feature_for_phase(phase: &str) -> Option<Feature> {
    match phase {
        "Matchmaking" | "ReadyCheck" => Some(Feature::AcceptMinimize),
        "ChampSelect" => Some(Feature::ChampSelectMinimize),
        _ => None,
    }
}

/// Phases that keep hidden client windows hidden; any other phase (game start,
/// a dodge back to the lobby) shows them again, minimized.
fn keeps_hidden(phase: &str) -> bool {
    matches!(phase, "ReadyCheck" | "ChampSelect")
}

/// Auto accept will answer this ready check by itself.
pub(crate) fn auto_accept_applies(cfg: &AppConfig, kind: QueueKind) -> bool {
    cfg.master_enabled && cfg.auto_accept && modes::feature_allows(cfg, Feature::AutoAccept, kind)
}

/// Whether a client `ShowMain` for `feature` in a `kind` game may be hidden
/// instead of minimized. Same switches and modes as minimizing, plus:
/// - ranked keeps today's behaviour (minimize on the ready check only, the
///   client stays reachable from the taskbar for picks and bans);
/// - a ready check is hidden only when auto accept answers it or the app's own
///   accept panel is on screen (`panel_shown`), so it can never be missed.
pub(crate) fn hide_allowed(cfg: &AppConfig, feature: Option<Feature>, kind: Option<QueueKind>, panel_shown: bool) -> bool {
    if !(cfg.master_enabled && cfg.hide_client_window) {
        return false;
    }
    let Some(kind) = kind.filter(|k| *k != QueueKind::Ranked) else {
        return false;
    };
    match feature {
        Some(Feature::AcceptMinimize) => {
            cfg.accept_minimize_client
                && modes::feature_allows(cfg, Feature::AcceptMinimize, kind)
                && (auto_accept_applies(cfg, kind) || panel_shown)
        }
        Some(Feature::ChampSelectMinimize) => {
            cfg.champ_select_minimize_client && modes::feature_allows(cfg, Feature::ChampSelectMinimize, kind)
        }
        _ => false,
    }
}

/// Whether a new ready check should bring the app forward with its accept
/// panel: the client is about to be hidden, and auto accept will not answer.
pub(crate) fn should_raise_panel(cfg: &AppConfig, kind: QueueKind) -> bool {
    hide_supported() && hide_allowed(cfg, Some(Feature::AcceptMinimize), Some(kind), true) && !auto_accept_applies(cfg, kind)
}

type QueueFetch = Pin<Box<dyn Future<Output = modes::QueueInfo> + Send>>;

/// The LCU subscription is the coordinator's only event queue. It runs
/// separately from gameflow automation so ready-check delays cannot hold it up.
/// This is the only place that minimizes or hides the client; the app shows it
/// only when the player asks ([`open_client`]) or to give back what it hid.
pub(super) fn start(app: AppHandle, lcu: SharedLcu, config: SharedConfig) {
    let mut events = lcu.subscribe_events();
    let (window_tx, mut window_rx) = mpsc::unbounded_channel::<WindowEvent>();
    let mut watching = client_window::watch(window_tx);
    HOOK_READY.store(watching, Ordering::SeqCst);
    let (panel_tx, mut panel_rx) = mpsc::unbounded_channel();
    let _ = PANEL_SIGNAL.set(panel_tx);
    spawn(async move {
        let mut phase = None;
        let mut phase_name = String::new();
        let mut shows = 0u8;
        let mut check = None;
        let mut flow = Flow::default();
        let mut kind: Option<QueueKind> = None;
        let mut queue_fetch: Option<QueueFetch> = None;
        let mut verify: Option<Pin<Box<tokio::time::Sleep>>> = None;
        loop {
            tokio::select! {
                biased;
                event = events.recv() => {
                    match event {
                        Ok(event) if event.uri == "/lol-gameflow/v1/gameflow-phase" => {
                            if let Some(name) = event.data.as_str() {
                                let next = feature_for_phase(name);
                                if next != phase || next.is_none() {
                                    if starts_new_flow(phase, next) {
                                        flow.reset(std::time::Instant::now());
                                        PLAYER_HOLD.store(false, Ordering::SeqCst);
                                        PANEL_SHOWN.store(false, Ordering::SeqCst);
                                    }
                                    // A show from the lobby can precede the phase update.
                                    if next.is_none() || phase.is_some() {
                                        check = None;
                                    }
                                    phase = next;
                                    shows = u8::from(check.is_some());
                                }
                                if name != phase_name {
                                    phase_name = name.to_string();
                                    if hide_feature_for_phase(name).is_some() {
                                        let lcu = SharedLcu::clone(&lcu);
                                        queue_fetch = Some(Box::pin(async move { lcu.fetch_current_queue().await }));
                                    } else {
                                        kind = None;
                                        queue_fetch = None;
                                    }
                                    if !keeps_hidden(name) {
                                        client_window::disarm();
                                        give_back(&app, &format!("進入 {name}"));
                                    }
                                }
                            }
                        }
                        Ok(event) if event.uri == lcu::UX_STATE_REQUEST_URI
                            && event.data.get("state").and_then(|state| state.as_str()) == Some("ShowMain") =>
                        {
                            let now = std::time::Instant::now();
                            Flow::push(&mut flow.show_mains, now);
                            let cfg = config.read().await.clone();
                            let hiding = watching && cfg.hide_client_window;
                            let feature = hide_feature_for_phase(&phase_name);
                            let allowed = hiding
                                && !flow.held()
                                && hide_allowed(&cfg, feature, kind, PANEL_SHOWN.load(Ordering::SeqCst));
                            if hiding {
                                let why = if allowed {
                                    "藏起接下來出現的視窗".to_string()
                                } else {
                                    hide_skip_reason(&cfg, feature, kind, flow.held())
                                };
                                log(&app, "sys", "用戶端 ShowMain", &format!(
                                    "t={}；階段 {}；{why}",
                                    client_window::clock_ms(),
                                    if phase_name.is_empty() { "（未知）" } else { &phase_name },
                                ));
                            }
                            if allowed {
                                // The hide replaces this show's minimize.
                                check = None;
                                if phase.is_some() {
                                    shows = shows.saturating_add(1);
                                }
                                arm_and_hide(&app, now, "ShowMain");
                                verify = Some(Box::pin(sleep(HIDE_CHECK)));
                            } else if shows < MAX_SHOWS_PER_PHASE && check.is_none() {
                                if phase.is_some() {
                                    shows += 1;
                                }
                                check = Some(Box::pin(settle_and_check(&lcu, &config, Instant::now(), phase)));
                            }
                        }
                        Err(RecvError::Lagged(count)) => {
                            if check.take().is_some() {
                                log_skip(&app, &format!("LCU 事件佇列遺漏 {count} 筆事件"));
                            }
                        }
                        Err(RecvError::Closed) => break,
                        _ => {}
                    }
                }
                window = window_rx.recv(), if watching => match window {
                    Some(event) => {
                        if event.kind == WindowEventKind::Restore {
                            Flow::push(&mut flow.restores, event.at);
                        }
                        let hiding = config.read().await.hide_client_window;
                        if hiding {
                            log_window_event(&app, &event, &flow);
                        }
                        if event.hidden {
                            log(&app, "act", "藏起用戶端", &format!(
                                "t={}；ShowWindowAsync(SW_HIDE)，{}",
                                event.clock,
                                since_show_main(&flow, event.at),
                            ));
                            verify = Some(Box::pin(sleep(HIDE_CHECK)));
                        }
                    }
                    None => watching = false,
                },
                Some(()) = panel_rx.recv() => {
                    // The accept panel is up: a ready check shown just now may
                    // be hidden after all.
                    let now = std::time::Instant::now();
                    let recent = flow
                        .show_mains
                        .last()
                        .copied()
                        .filter(|s| now.saturating_duration_since(*s) < SHOW_MAIN_PAIRING);
                    let cfg = config.read().await.clone();
                    if let Some(show_main) = recent
                        && watching
                        && !flow.held()
                        && hide_allowed(&cfg, hide_feature_for_phase(&phase_name), kind, true)
                    {
                        check = None;
                        arm_and_hide(&app, show_main, "手動接受面板已跳出");
                        verify = Some(Box::pin(sleep(HIDE_CHECK)));
                    }
                }
                queue = async {
                    match &mut queue_fetch {
                        Some(fetch) => fetch.await,
                        None => pending().await,
                    }
                } => {
                    queue_fetch = None;
                    kind = Some(queue.kind()).filter(|k| *k != QueueKind::Unknown);
                }
                () = async {
                    match &mut verify {
                        Some(timer) => timer.await,
                        None => pending().await,
                    }
                } => {
                    verify = None;
                    let stuck = client_window::hidden_but_visible();
                    if !stuck.is_empty() {
                        log(&app, "err", "藏起用戶端沒有生效", &format!(
                            "t={}；{} 個視窗還在畫面上，改用 ux-minimize 縮小",
                            client_window::clock_ms(),
                            stuck.len(),
                        ));
                        minimize_client_logged(&app, &lcu).await;
                    }
                }
                eligibility = async {
                    match &mut check {
                        Some(check) => check.await,
                        None => pending().await,
                    }
                } => {
                    check = None;
                    match eligibility {
                        Ok(Some(feature)) if phase.is_none() || phase == Some(feature) => {
                            phase = Some(feature);
                            shows = shows.max(1);
                            if !flow.held() {
                                minimize_client_logged(&app, &lcu).await;
                            } else if !flow.hold_logged {
                                flow.hold_logged = true;
                                log(
                                    &app,
                                    "skip",
                                    "略過縮小用戶端（手動保護）",
                                    "你在這場自己打開了用戶端，這場剩下的流程不再自動縮小；下一場重新開始",
                                );
                            }
                        }
                        Ok(_) => {}
                        Err(reason) => log_skip(&app, &reason),
                    }
                }
            }
        }
    });
}

/// Arms the hook for the rest of the pairing window after `show_main` and
/// hides a client main window that is already on screen.
fn arm_and_hide(app: &AppHandle, show_main: std::time::Instant, cause: &str) {
    client_window::arm_until(show_main + SHOW_MAIN_PAIRING);
    let hidden = client_window::hide_visible_main_windows();
    if !hidden.is_empty() {
        log(app, "act", "藏起用戶端", &format!(
            "t={}；ShowWindowAsync(SW_HIDE) {} 個已在畫面上的視窗（{cause}）",
            client_window::clock_ms(),
            hidden.len(),
        ));
    }
}

/// Shows what the app hid again, minimized and without focus.
fn give_back(app: &AppHandle, why: &str) {
    if client_window::hidden_windows().is_empty() {
        return;
    }
    let shown = client_window::show_hidden(ShowAs::MinimizedNoFocus);
    log(app, "act", "還原用戶端", &format!(
        "t={}；ShowWindowAsync(SW_SHOWMINNOACTIVE) {shown} 個視窗，最小化在工作列（{why}）",
        client_window::clock_ms(),
    ));
}

/// App exit: nothing stays hidden behind it.
pub fn on_exit() {
    client_window::disarm();
    let _ = client_window::show_hidden(ShowAs::MinimizedNoFocus);
}

/// The 打開客戶端 button (overview and tray): shows what the app hid, or asks
/// the client to show itself, and keeps it shown for the rest of this game.
pub async fn open_client(app: &AppHandle, lcu: &SharedLcu) -> Result<(), String> {
    PLAYER_HOLD.store(true, Ordering::SeqCst);
    client_window::disarm();
    let shown = client_window::show_hidden(ShowAs::Front);
    if shown > 0 {
        log(app, "act", "打開用戶端", &format!(
            "t={}；還原 {shown} 個藏起的視窗；這場不再藏或縮小",
            client_window::clock_ms()
        ));
        return Ok(());
    }
    match lcu.show_client().await {
        Ok(()) => {
            log(app, "act", "打開用戶端", "POST /riotclient/ux-show；這場不再藏或縮小");
            Ok(())
        }
        Err(e) => {
            log(app, "err", "打開用戶端失敗", &e);
            Err(e)
        }
    }
}

fn since_show_main(flow: &Flow, at: std::time::Instant) -> String {
    match flow.show_mains.last() {
        Some(s) if at >= *s => format!("ShowMain 後 {} ms", at.duration_since(*s).as_millis()),
        Some(s) => format!("ShowMain 前 {} ms", s.duration_since(at).as_millis()),
        None => "沒有 ShowMain".to_string(),
    }
}

fn log_window_event(app: &AppHandle, event: &WindowEvent, flow: &Flow) {
    let kind = match event.kind {
        WindowEventKind::Show => "顯示",
        WindowEventKind::Restore => "從最小化還原",
    };
    let what = match (event.main, event.hidden) {
        (_, true) => "已藏起",
        (true, false) => "主視窗，沒藏",
        (false, false) => "不是主視窗",
    };
    log(app, "sys", "用戶端視窗事件", &format!(
        "t={}；{kind}；hwnd {:#x}；class {}；{what}；{}",
        event.clock,
        event.hwnd,
        if event.class.is_empty() { "?" } else { &event.class },
        since_show_main(flow, event.at),
    ));
}

/// Why a `ShowMain` is not hidden, for the diagnostic log.
fn hide_skip_reason(cfg: &AppConfig, feature: Option<Feature>, kind: Option<QueueKind>, held: bool) -> String {
    if held {
        return "這場你自己打開過用戶端，不藏".to_string();
    }
    match (feature, kind) {
        (None, _) => "這個階段不藏".to_string(),
        (_, None) => "還不知道模式，改走縮小".to_string(),
        (_, Some(QueueKind::Ranked)) => "積分模式不藏，維持縮小".to_string(),
        (Some(Feature::AcceptMinimize), Some(kind)) if cfg.accept_minimize_client && !auto_accept_applies(cfg, kind) => {
            "自動接受沒開，等手動接受面板跳出才藏".to_string()
        }
        _ => "這個模式或開關不藏".to_string(),
    }
}

fn feature_for_phase(phase: &str) -> Option<Feature> {
    match phase {
        "ReadyCheck" => Some(Feature::AcceptMinimize),
        "ChampSelect" => Some(Feature::ChampSelectMinimize),
        _ => None,
    }
}

async fn settle_and_check(
    lcu: &SharedLcu,
    config: &SharedConfig,
    received: Instant,
    expected: Option<Feature>,
) -> Result<Option<Feature>, String> {
    sleep_until(received + SETTLE).await;

    // ShowMain can precede the phase event. Use the live phase after settling,
    // and recheck the config after the requests in case it changed meanwhile.
    let (phase, queue) = tokio::join!(lcu.fetch_gameflow_phase(), lcu.fetch_current_queue());
    let phase = phase.ok_or("無法讀取目前的 LCU 階段")?;
    let Some(feature) = feature_for_phase(&phase) else {
        return Ok(None);
    };
    if expected.is_some_and(|expected| expected != feature) {
        return Ok(None);
    }
    let cfg = config.read().await;
    if !cfg.master_enabled || !modes::feature_enabled(&cfg, feature) {
        return Ok(None);
    }
    let queue_id = queue
        .id
        .ok_or_else(|| format!("無法讀取目前的模式（{phase}，缺少 queue ID）"))?;
    let kind = queue.kind();
    if !modes::feature_allows(&cfg, feature, kind) {
        return Err(format!(
            "模式不符（{phase}／{}，queue ID {queue_id}）",
            kind.label()
        ));
    }
    Ok(Some(feature))
}

async fn minimize_client_logged(app: &AppHandle, lcu: &SharedLcu) {
    let (kind, title, reason) = match lcu.minimize_client().await {
        Ok(()) => (
            "act",
            "縮小用戶端".to_string(),
            "POST /riotclient/ux-minimize".to_string(),
        ),
        Err(e) => ("err", "縮小用戶端失敗".to_string(), e),
    };
    log(app, kind, &title, &reason);
}

fn log_skip(app: &AppHandle, reason: &str) {
    log(app, "skip", "略過縮小用戶端（ShowMain）", reason);
}

fn log(app: &AppHandle, kind: &str, title: &str, reason: &str) {
    let _ = app.emit(
        "lcu-log",
        serde_json::json!({ "kind": kind, "title": title, "reason": reason }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_restore_without_show_main_is_the_player() {
        let t0 = std::time::Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut flow = Flow::default();
        // Ready check: the client shows itself and the restore follows it.
        Flow::push(&mut flow.show_mains, at(0));
        Flow::push(&mut flow.restores, at(40));
        assert!(!flow.opened_by_player(), "the client's own ShowMain restore");
        // The restore can also reach us before the WS event.
        Flow::push(&mut flow.restores, at(9_960));
        Flow::push(&mut flow.show_mains, at(10_000));
        assert!(!flow.opened_by_player());
        // Champ select: the player opens it to look at the bench.
        Flow::push(&mut flow.restores, at(20_000));
        assert!(flow.opened_by_player(), "no ShowMain near this restore");
        // FINALIZATION ShowMain later on does not undo that.
        Flow::push(&mut flow.show_mains, at(35_000));
        assert!(flow.opened_by_player());
        // The next game starts clean.
        flow.hold_logged = true;
        flow.reset(at(60_000));
        assert!(!flow.opened_by_player());
        assert!(!flow.hold_logged);
    }

    #[test]
    fn a_new_game_starts_at_ready_check_or_a_bare_champ_select() {
        let accept = Some(Feature::AcceptMinimize);
        let champ = Some(Feature::ChampSelectMinimize);
        assert!(starts_new_flow(None, accept));
        assert!(starts_new_flow(champ, accept), "a requeue after a dodge");
        assert!(!starts_new_flow(accept, champ), "same game");
        assert!(starts_new_flow(None, champ), "custom game without a ready check");
        assert!(!starts_new_flow(champ, None));
    }

    #[test]
    fn only_ready_check_and_champ_select_can_minimize() {
        assert_eq!(
            feature_for_phase("ReadyCheck"),
            Some(Feature::AcceptMinimize)
        );
        assert_eq!(
            feature_for_phase("ChampSelect"),
            Some(Feature::ChampSelectMinimize)
        );
        assert_eq!(feature_for_phase("FINALIZATION"), None);
        assert_eq!(feature_for_phase("Lobby"), None);
    }

    fn hiding_cfg() -> AppConfig {
        AppConfig {
            master_enabled: true,
            hide_client_window: true,
            auto_accept: true,
            accept_minimize_client: true,
            champ_select_minimize_client: true,
            ..AppConfig::default()
        }
    }

    #[test]
    fn the_ready_check_show_main_comes_in_matchmaking() {
        assert_eq!(hide_feature_for_phase("Matchmaking"), Some(Feature::AcceptMinimize));
        assert_eq!(hide_feature_for_phase("ReadyCheck"), Some(Feature::AcceptMinimize));
        assert_eq!(hide_feature_for_phase("ChampSelect"), Some(Feature::ChampSelectMinimize));
        for phase in ["Lobby", "None", "GameStart", "InProgress", "EndOfGame", ""] {
            assert_eq!(hide_feature_for_phase(phase), None, "{phase}");
        }
    }

    #[test]
    fn hidden_windows_come_back_once_the_flow_leaves_ready_check_and_champ_select() {
        assert!(keeps_hidden("ReadyCheck"));
        assert!(keeps_hidden("ChampSelect"));
        for phase in ["GameStart", "InProgress", "Matchmaking", "Lobby", "None", "EndOfGame"] {
            assert!(!keeps_hidden(phase), "{phase} shows the client again");
        }
    }

    #[test]
    fn hiding_follows_the_minimize_switches_and_modes() {
        let cfg = hiding_cfg();
        let aram = Some(QueueKind::Aram);
        let accept = Some(Feature::AcceptMinimize);
        let champ = Some(Feature::ChampSelectMinimize);
        assert!(hide_allowed(&cfg, accept, aram, false), "auto accept answers it");
        assert!(hide_allowed(&cfg, champ, aram, false));
        assert!(!hide_allowed(&cfg, None, aram, true), "lobby or game");
        assert!(!hide_allowed(&cfg, accept, None, true), "mode not known yet");
        assert!(!hide_allowed(&AppConfig { hide_client_window: false, ..cfg.clone() }, accept, aram, true));
        assert!(!hide_allowed(&AppConfig { master_enabled: false, ..cfg.clone() }, accept, aram, true));
        let no_champ_min = AppConfig { champ_select_minimize_client: false, ..cfg.clone() };
        assert!(!hide_allowed(&no_champ_min, champ, aram, false));
        let no_accept_min = AppConfig { accept_minimize_client: false, ..cfg.clone() };
        assert!(!hide_allowed(&no_accept_min, accept, aram, true));
        assert!(!hide_allowed(&cfg, accept, Some(QueueKind::Custom), true), "custom games stay manual");
    }

    #[test]
    fn ranked_keeps_minimizing_and_never_hides() {
        let cfg = hiding_cfg();
        let ranked = Some(QueueKind::Ranked);
        assert!(!hide_allowed(&cfg, Some(Feature::AcceptMinimize), ranked, true));
        assert!(!hide_allowed(&cfg, Some(Feature::ChampSelectMinimize), ranked, true));
        assert!(!should_raise_panel(&AppConfig { auto_accept: false, ..cfg }, QueueKind::Ranked));
    }

    #[test]
    fn without_auto_accept_a_ready_check_hides_only_behind_the_panel() {
        let cfg = AppConfig { auto_accept: false, ..hiding_cfg() };
        let (accept, aram) = (Some(Feature::AcceptMinimize), Some(QueueKind::Aram));
        assert!(!hide_allowed(&cfg, accept, aram, false), "the player could miss it");
        assert!(hide_allowed(&cfg, accept, aram, true), "the app's panel is up");
        assert!(hide_allowed(&cfg, Some(Feature::ChampSelectMinimize), aram, false), "champ select needs no answer");
        assert!(!auto_accept_applies(&cfg, QueueKind::Aram));
        assert!(auto_accept_applies(&hiding_cfg(), QueueKind::Aram));
    }

    #[test]
    fn the_panel_is_raised_only_when_hiding_would_leave_the_ready_check_unseen() {
        HOOK_READY.store(true, Ordering::SeqCst);
        let manual = AppConfig { auto_accept: false, ..hiding_cfg() };
        assert!(should_raise_panel(&manual, QueueKind::Aram));
        assert!(!should_raise_panel(&hiding_cfg(), QueueKind::Aram), "auto accept answers it");
        assert!(!should_raise_panel(&AppConfig { hide_client_window: false, ..manual.clone() }, QueueKind::Aram));
        assert!(!should_raise_panel(&AppConfig { accept_minimize_client: false, ..manual.clone() }, QueueKind::Aram));
        HOOK_READY.store(false, Ordering::SeqCst);
        assert!(!should_raise_panel(&manual, QueueKind::Aram), "no hooks: the client is only minimized");
    }

    #[test]
    fn the_skip_reason_names_what_blocks_the_hide() {
        let cfg = AppConfig { auto_accept: false, ..hiding_cfg() };
        let accept = Some(Feature::AcceptMinimize);
        assert!(hide_skip_reason(&cfg, accept, Some(QueueKind::Aram), false).contains("手動接受面板"));
        assert!(hide_skip_reason(&cfg, accept, Some(QueueKind::Ranked), false).contains("積分"));
        assert!(hide_skip_reason(&cfg, accept, None, false).contains("模式"));
        assert!(hide_skip_reason(&cfg, accept, Some(QueueKind::Aram), true).contains("自己打開"));
    }
}
