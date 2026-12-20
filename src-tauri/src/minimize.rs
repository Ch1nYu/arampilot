use crate::modes::{self, Feature};
use std::{future::pending, time::Duration};
use tauri::{AppHandle, Emitter, async_runtime::spawn};
use tokio::{
    sync::broadcast::error::RecvError,
    time::{Instant, sleep_until},
};

use super::{SharedConfig, SharedLcu, lcu};

const SETTLE: Duration = Duration::from_millis(200);
/// A window restore this close to a `ShowMain` is the client showing itself;
/// any other restore is the player opening it.
const SHOW_MAIN_PAIRING: Duration = Duration::from_millis(1500);
/// `ShowMain` requests acted on per phase: the client may show itself again
/// after the first minimize, but a request loop never runs away.
const MAX_SHOWS_PER_PHASE: u8 = 2;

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
}

/// A ready check, or champ select without one (custom games), starts a game.
fn starts_new_flow(previous: Option<Feature>, next: Option<Feature>) -> bool {
    match next {
        Some(Feature::AcceptMinimize) => true,
        Some(_) => previous.is_none(),
        None => false,
    }
}

/// The LCU subscription is the coordinator's only event queue. It runs
/// separately from gameflow automation so ready-check delays cannot hold it up.
/// This is the only place that minimizes the client; the app never shows it.
pub(super) fn start(app: AppHandle, lcu: SharedLcu, config: SharedConfig) {
    let mut events = lcu.subscribe_events();
    let (restore_tx, mut restore_rx) = tokio::sync::mpsc::unbounded_channel();
    let mut watching = crate::client_window::watch_restores(restore_tx);
    spawn(async move {
        let mut phase = None;
        let mut shows = 0u8;
        let mut check = None;
        let mut flow = Flow::default();
        loop {
            tokio::select! {
                biased;
                event = events.recv() => {
                    match event {
                        Ok(event) if event.uri == "/lol-gameflow/v1/gameflow-phase" => {
                            if let Some(phase_name) = event.data.as_str() {
                                let next = feature_for_phase(phase_name);
                                if next != phase || next.is_none() {
                                    if starts_new_flow(phase, next) {
                                        flow.reset(std::time::Instant::now());
                                    }
                                    // A show from the lobby can precede the phase update.
                                    if next.is_none() || phase.is_some() {
                                        check = None;
                                    }
                                    phase = next;
                                    shows = u8::from(check.is_some());
                                }
                            }
                        }
                        Ok(event) if event.uri == lcu::UX_STATE_REQUEST_URI
                            && event.data.get("state").and_then(|state| state.as_str()) == Some("ShowMain") =>
                        {
                            Flow::push(&mut flow.show_mains, std::time::Instant::now());
                            if shows < MAX_SHOWS_PER_PHASE && check.is_none() {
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
                restore = restore_rx.recv(), if watching => match restore {
                    Some(at) => Flow::push(&mut flow.restores, at),
                    None => watching = false,
                },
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
                            if !flow.opened_by_player() {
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
}
