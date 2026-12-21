//! The app's own ready-check panel: what the overview shows so the player can
//! accept or decline without the client on screen (it may be hidden or
//! minimized, see `minimize`).
//!
//! Pure state; `lib.rs` feeds it every `/lol-matchmaking/v1/ready-check`
//! event, raises the window when [`crate::minimize::should_raise_panel`] says
//! so, and emits [`ReadyCheckView`] as `client-ready-check`.

use std::sync::Mutex;

/// How long a ready check lasts: LCU's `timer` counts up from 0 to this.
pub const READY_CHECK_SECS: f64 = 12.0;

/// What the overview shows about the current ready check.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
pub struct ReadyCheckView {
    /// A ready check is on (`state` = `InProgress`).
    pub active: bool,
    /// The player's answer: `None`, `Accepted` or `Declined`.
    pub response: String,
    /// Seconds left when this event arrived.
    pub left_sec: f64,
    /// Auto accept will answer it.
    pub auto_accept: bool,
    /// The app came to the front for it.
    pub raised: bool,
}

/// Seconds left in a ready check whose `timer` (seconds elapsed) is `timer`.
pub fn seconds_left(timer: Option<f64>) -> f64 {
    match timer {
        Some(t) if t.is_finite() && t >= 0.0 => (READY_CHECK_SECS - t).clamp(0.0, READY_CHECK_SECS),
        _ => READY_CHECK_SECS,
    }
}

/// Reads one ready-check payload (`null` after a `Delete` means none).
pub fn read(data: &serde_json::Value) -> (bool, String, f64) {
    let active = data.get("state").and_then(|v| v.as_str()) == Some("InProgress");
    let response = data
        .get("playerResponse")
        .and_then(|v| v.as_str())
        .unwrap_or("None")
        .to_string();
    (active, response, seconds_left(data.get("timer").and_then(|v| v.as_f64())))
}

static VIEW: Mutex<Option<ReadyCheckView>> = Mutex::new(None);

fn view() -> std::sync::MutexGuard<'static, Option<ReadyCheckView>> {
    VIEW.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether a ready check is on right now.
pub fn is_active() -> bool {
    view().as_ref().is_some_and(|v| v.active)
}

/// A new ready check: how it is answered and whether the app came forward.
pub fn begin(auto_accept: bool, raised: bool) {
    *view() = Some(ReadyCheckView { active: true, auto_accept, raised, ..Default::default() });
}

/// The app came forward for the ready check that is on: remembered, so the
/// window is unpinned when it ends. `None` when no ready check is on.
pub fn mark_raised() -> Option<ReadyCheckView> {
    let mut current = view();
    let v = current.as_mut().filter(|v| v.active)?;
    v.raised = true;
    Some(v.clone())
}

/// Folds one ready-check event into the view and returns it.
pub fn update(data: &serde_json::Value) -> ReadyCheckView {
    let (active, response, left_sec) = read(data);
    let mut current = view();
    let next = match current.as_ref() {
        Some(v) if active => ReadyCheckView { active, response, left_sec, ..v.clone() },
        _ => ReadyCheckView { active, response, left_sec, ..Default::default() },
    };
    *current = Some(next.clone()).filter(|v| v.active);
    next
}

/// The current view, for a page that just opened.
pub fn current() -> ReadyCheckView {
    view().clone().unwrap_or_default()
}

/// The phase moved on without a closing ready-check event.
pub fn clear() {
    *view() = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The view is one static: tests that change it take turns.
    static VIEW_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn the_timer_counts_up_to_twelve_seconds() {
        assert_eq!(seconds_left(Some(0.0)), 12.0);
        assert_eq!(seconds_left(Some(4.5)), 7.5);
        assert_eq!(seconds_left(Some(13.0)), 0.0);
        assert_eq!(seconds_left(None), 12.0);
        assert_eq!(seconds_left(Some(-1.0)), 12.0);
        assert_eq!(seconds_left(Some(f64::NAN)), 12.0);
    }

    #[test]
    fn a_ready_check_is_followed_from_start_to_answer_to_end() {
        let _turn = VIEW_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        clear();
        assert!(!is_active());
        begin(false, true);
        assert!(is_active());
        let v = update(&json!({ "state": "InProgress", "playerResponse": "None", "timer": 2.0 }));
        assert_eq!(
            v,
            ReadyCheckView { active: true, response: "None".into(), left_sec: 10.0, auto_accept: false, raised: true }
        );
        let v = update(&json!({ "state": "InProgress", "playerResponse": "Accepted", "timer": 5.0 }));
        assert_eq!(v.response, "Accepted");
        assert!(v.raised, "kept from begin");
        assert_eq!(current(), v);
        let v = update(&json!({ "state": "EveryoneReady", "playerResponse": "Accepted", "timer": 7.0 }));
        assert!(!v.active && !v.raised);
        assert!(!is_active());
        assert_eq!(current(), ReadyCheckView::default());
        assert!(!update(&serde_json::Value::Null).active, "a Delete event");
    }

    #[test]
    fn a_late_raise_is_remembered_only_while_a_ready_check_is_on() {
        let _turn = VIEW_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        clear();
        assert_eq!(mark_raised(), None, "nothing to answer, nothing to pin");
        begin(true, false);
        update(&json!({ "state": "InProgress", "playerResponse": "None", "timer": 3.0 }));
        let v = mark_raised().expect("auto accept failed during this ready check");
        assert!(v.raised && v.auto_accept && v.active);
        assert!(current().raised, "kept, so the window is unpinned when it ends");
        clear();
    }
}
