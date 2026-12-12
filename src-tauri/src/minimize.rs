use crate::modes::{self, Feature};
use std::{future::pending, time::Duration};
use tauri::{AppHandle, Emitter, async_runtime::spawn};
use tokio::{
    sync::broadcast::error::RecvError,
    time::{Instant, sleep_until},
};

use super::{SharedConfig, SharedLcu, lcu};

const SETTLE: Duration = Duration::from_millis(200);

/// The LCU subscription is the coordinator's only event queue. It runs
/// separately from gameflow automation so ready-check delays cannot hold it up.
pub(super) fn start(app: AppHandle, lcu: SharedLcu, config: SharedConfig) {
    let mut events = lcu.subscribe_events();
    spawn(async move {
        let mut phase = None;
        let mut used = false;
        let mut check = None;
        loop {
            tokio::select! {
                biased;
                event = events.recv() => {
                    match event {
                        Ok(event) if event.uri == "/lol-gameflow/v1/gameflow-phase" => {
                            if let Some(phase_name) = event.data.as_str() {
                                let next = feature_for_phase(phase_name);
                                if next != phase || next.is_none() {
                                    // A show from the lobby can precede the phase update.
                                    if next.is_none() || phase.is_some() {
                                        check = None;
                                    }
                                    phase = next;
                                    used = check.is_some();
                                }
                            }
                        }
                        Ok(event) if !used && check.is_none()
                            && event.uri == lcu::UX_STATE_REQUEST_URI
                            && event.data.get("state").and_then(|state| state.as_str()) == Some("ShowMain") =>
                        {
                            used = phase.is_some();
                            check = Some(Box::pin(settle_and_check(&lcu, &config, Instant::now(), phase)));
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
                            used = true;
                            minimize_client_logged(&app, &lcu).await;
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
