//! Connection health bookkeeping for the LCU client and its WebSocket, plus
//! the redaction used by the diagnostics export.
//!
//! Pure state: `lcu.rs` feeds it events with a timestamp, the settings page
//! reads a [`HealthSnapshot`]. Nothing here touches the network or the disk.

use std::collections::{HashMap, VecDeque};

use serde::Serialize;

/// Disconnects kept for the settings page.
pub const KEEP_DROPS: usize = 5;
/// The same log line is written at most once per this many ms.
pub const LOG_THROTTLE_MS: u64 = 60_000;

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropEvent {
    pub at_ms: u64,
    pub reason: String,
}

/// What the settings page shows.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthSnapshot {
    pub connected: bool,
    pub port: Option<u16>,
    pub connected_since_ms: Option<u64>,
    pub ws_connected: bool,
    pub ws_since_ms: Option<u64>,
    /// Same-client WebSocket reconnects since the app started.
    pub reconnects: u32,
    /// Newest first.
    pub recent_drops: Vec<DropEvent>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum WsSubscription {
    First,
    AfterFailedAttempt,
    Reconnected,
}

#[derive(Debug, Default)]
pub struct ConnectionHealth {
    port: Option<u16>,
    connected_since_ms: Option<u64>,
    ws_since_ms: Option<u64>,
    /// A WebSocket already subscribed for the current client login.
    subscribed_this_auth: bool,
    ws_attempt_failed: bool,
    reconnects: u32,
    drops: VecDeque<DropEvent>,
    last_logged: HashMap<String, u64>,
}

impl ConnectionHealth {
    /// A new client (or a new login on it) was detected.
    pub fn on_auth(&mut self, port: u16, now: u64) {
        self.port = Some(port);
        self.connected_since_ms = Some(now);
        self.ws_since_ms = None;
        self.subscribed_this_auth = false;
        self.ws_attempt_failed = false;
    }

    /// The client process is gone.
    pub fn on_client_gone(&mut self, now: u64) {
        if self.port.is_some() {
            self.push_drop(now, "LoL 用戶端已關閉");
        }
        self.port = None;
        self.connected_since_ms = None;
        self.ws_since_ms = None;
        self.subscribed_this_auth = false;
        self.ws_attempt_failed = false;
    }

    /// A delayed first subscription can also miss events after the HTTP sync.
    pub fn on_ws_subscribed(&mut self, now: u64) -> WsSubscription {
        let subscription = if self.subscribed_this_auth {
            self.reconnects += 1;
            WsSubscription::Reconnected
        } else if self.ws_attempt_failed {
            WsSubscription::AfterFailedAttempt
        } else {
            WsSubscription::First
        };
        self.subscribed_this_auth = true;
        self.ws_since_ms = Some(now);
        self.ws_attempt_failed = false;
        subscription
    }

    pub fn ws_is_subscribed(&self) -> bool {
        self.ws_since_ms.is_some()
    }

    /// The WebSocket ended or failed to open. True when this reason should be
    /// logged (and listed): once per [`LOG_THROTTLE_MS`] per reason, so a client
    /// that is still starting up does not flood the log every 2 seconds.
    pub fn on_ws_ended(&mut self, now: u64, reason: &str) -> bool {
        self.ws_attempt_failed = true;
        self.ws_since_ms = None;
        if !self.should_log(reason, now) {
            return false;
        }
        self.push_drop(now, reason);
        true
    }

    fn should_log(&mut self, key: &str, now: u64) -> bool {
        match self.last_logged.get(key) {
            Some(last) if now.saturating_sub(*last) < LOG_THROTTLE_MS => false,
            _ => {
                self.last_logged.insert(key.to_string(), now);
                true
            }
        }
    }

    fn push_drop(&mut self, now: u64, reason: &str) {
        self.drops.push_front(DropEvent { at_ms: now, reason: reason.to_string() });
        self.drops.truncate(KEEP_DROPS);
    }

    pub fn snapshot(&self) -> HealthSnapshot {
        HealthSnapshot {
            connected: self.port.is_some(),
            port: self.port,
            connected_since_ms: self.connected_since_ms,
            ws_connected: self.ws_since_ms.is_some(),
            ws_since_ms: self.ws_since_ms,
            reconnects: self.reconnects,
            recent_drops: self.drops.iter().cloned().collect(),
        }
    }
}

/// Replacement text for redacted personal data.
pub const MASK: &str = "[已遮罩]";

/// Replace every `secrets` entry (account names, puuids, friend names) and
/// anything shaped like `name#tag`, a puuid or a UUID with [`MASK`]. Longer secrets go
/// first so a name never leaves part of a longer one behind. Returns the text
/// and how many replacements were made.
pub fn redact(text: &str, secrets: &[String]) -> (String, usize) {
    let mut sorted: Vec<&str> = secrets
        .iter()
        .map(|s| s.trim())
        .filter(|s| s.chars().count() >= 2)
        .collect();
    sorted.sort_by_key(|s| std::cmp::Reverse(s.len()));
    sorted.dedup();
    let mut out = text.to_string();
    let mut count = 0;
    for secret in sorted {
        let hits = out.matches(secret).count();
        if hits > 0 {
            count += hits;
            out = out.replace(secret, MASK);
        }
    }
    for re in [&*TAGGED_NAME_RE, &*PUUID_RE, &*UUID_RE] {
        let hits = re.find_iter(&out).count();
        if hits > 0 {
            count += hits;
            out = re.replace_all(&out, MASK).into_owned();
        }
    }
    (out, count)
}

/// Player names the execution log holds in known places: `目前帳號` (the
/// account that logged in), the old `帳號設定已切換` line, and the friend that
/// sent an auto-accepted invite (`<name> 的邀請：...`), plus anything shaped like
/// `name#tag` in any line. Read from the log itself so names written by earlier
/// sessions are found while the client is closed.
pub fn log_names(log: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in log.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let field = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").trim();
        let reason = field("reason");
        let named = match field("title") {
            "目前帳號" => Some(reason),
            "帳號設定已切換" => Some(reason.strip_prefix("目前帳號：").unwrap_or(reason)),
            "已自動接受組隊邀請" => reason.split_once(" 的邀請").map(|(name, _)| name),
            _ => None,
        };
        if let Some(name) = named.map(str::trim).filter(|n| !n.is_empty()) {
            out.push(name.to_string());
        }
        for text in [field("title"), reason] {
            out.extend(TAGGED_NAME_RE.find_iter(text).map(|m| m.as_str().to_string()));
        }
    }
    out.sort();
    out.dedup();
    out
}

/// `gameName#tagLine` without spaces: Riot tags are 3-5 letters or digits (older
/// regional ones like `tw2`). Names with spaces are caught by [`log_names`]'
/// known lines; this is the net for every other line. `[`/`]` stay out so a
/// name already masked is not counted twice.
static TAGGED_NAME_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(r#"[^\s"\#，,：:；;（）()「」【】\[\]/{}<>|]{1,16}#[0-9A-Za-z]{2,5}"#).unwrap()
});

/// Riot puuids are 78 url-safe base64 characters.
static PUUID_RE: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"\b[A-Za-z0-9_-]{70,90}\b").unwrap());
/// Older summoner and chat ids are UUIDs.
static UUID_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b").unwrap()
});

/// The last `n` lines of `text`.
pub fn tail_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(n);
    let mut out = lines[start..].join("\n");
    if !out.is_empty() {
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_first_subscription_is_not_a_reconnect() {
        let mut h = ConnectionHealth::default();
        h.on_auth(5000, 1);
        assert_eq!(h.on_ws_subscribed(2), WsSubscription::First);
        assert_eq!(h.snapshot().reconnects, 0);
        assert!(h.snapshot().ws_connected);
    }

    #[test]
    fn test_same_login_resubscribe_is_a_reconnect() {
        let mut h = ConnectionHealth::default();
        h.on_auth(5000, 1);
        h.on_ws_subscribed(2);
        assert!(h.on_ws_ended(3, "連線中斷"));
        assert!(!h.snapshot().ws_connected);
        assert_eq!(h.on_ws_subscribed(4), WsSubscription::Reconnected);
        assert_eq!(h.snapshot().reconnects, 1);
    }

    #[test]
    fn test_new_login_resets_reconnect_detection() {
        let mut h = ConnectionHealth::default();
        h.on_auth(5000, 1);
        h.on_ws_subscribed(2);
        h.on_ws_ended(3, "連線中斷");
        // A new client already gets a full sync from the connected status.
        h.on_auth(6000, 4);
        assert_eq!(h.on_ws_subscribed(5), WsSubscription::First);
        h.on_client_gone(6);
        h.on_auth(6000, 7);
        assert_eq!(h.on_ws_subscribed(8), WsSubscription::First);
    }

    #[test]
    fn test_first_subscription_after_failure_requests_sync_without_counting_a_reconnect() {
        let mut h = ConnectionHealth::default();
        h.on_auth(5000, 1);
        h.on_ws_ended(2, "連線被拒");
        assert_eq!(h.on_ws_subscribed(3), WsSubscription::AfterFailedAttempt);
        assert_eq!(h.snapshot().reconnects, 0);
    }

    #[test]
    fn test_same_reason_is_throttled_and_drops_are_capped() {
        let mut h = ConnectionHealth::default();
        h.on_auth(5000, 0);
        assert!(h.on_ws_ended(1_000, "連線逾時"));
        assert!(!h.on_ws_ended(2_000, "連線逾時"));
        assert!(h.on_ws_ended(2_000, "連線失敗"));
        assert!(h.on_ws_ended(1_000 + LOG_THROTTLE_MS, "連線逾時"));
        for i in 0..10 {
            h.on_ws_ended(10 * LOG_THROTTLE_MS, &format!("原因 {i}"));
        }
        let drops = h.snapshot().recent_drops;
        assert_eq!(drops.len(), KEEP_DROPS);
        assert_eq!(drops[0].reason, "原因 9", "newest first");
    }

    #[test]
    fn test_client_gone_is_listed_once() {
        let mut h = ConnectionHealth::default();
        h.on_client_gone(1);
        assert!(h.snapshot().recent_drops.is_empty(), "nothing was connected");
        h.on_auth(5000, 2);
        h.on_client_gone(3);
        let snap = h.snapshot();
        assert!(!snap.connected);
        assert_eq!(snap.recent_drops.len(), 1);
        assert_eq!(snap.recent_drops[0].reason, "LoL 用戶端已關閉");
    }

    #[test]
    fn test_redact_masks_names_puuids_and_uuids() {
        let puuid = "a".repeat(78);
        let text = format!(
            "已按讚 小明#TW1 與 小明#TW2；puuid {puuid}；chat 0f8fad5b-d9cb-469f-a165-70867728950e；英雄 阿璃"
        );
        let secrets = vec!["小明#TW1".to_string(), "小明".to_string(), " ".to_string()];
        let (out, count) = redact(&text, &secrets);
        assert!(!out.contains("小明"));
        assert!(!out.contains(&puuid));
        assert!(!out.contains("0f8fad5b"));
        assert!(out.contains("阿璃"), "champion names stay");
        assert_eq!(count, 4);
    }

    #[test]
    fn test_log_names_reads_accounts_and_invites_from_old_lines() {
        let log = [
            r#"{"kind":"sys","title":"目前帳號","reason":"分身 帳號#jp1"}"#,
            r#"{"kind":"act","title":"已自動接受組隊邀請","reason":"小美#4321 的邀請：POST /x/{id}/accept"}"#,
            r#"{"kind":"sys","title":"帳號設定已切換","reason":"目前帳號：舊分身#tw2"}"#,
            r#"{"kind":"sys","title":"遊戲流程階段變更：Lobby","reason":"Gameflow Phase"}"#,
            "not json 路人#KR1",
        ]
        .join("
");
        assert_eq!(log_names(&log), vec!["分身 帳號#jp1", "小美#4321", "帳號#jp1", "舊分身#tw2"]);
        let (out, _) = redact("隊友 路人#KR1 加入；ARAM #3", &[]);
        assert_eq!(out, "隊友 [已遮罩] 加入；ARAM #3", "tagged names are masked without a list");
    }

    #[test]
    fn test_tail_lines_keeps_the_newest() {
        assert_eq!(tail_lines("a\nb\nc\n", 2), "b\nc\n");
        assert_eq!(tail_lines("a\nb", 5), "a\nb\n");
        assert_eq!(tail_lines("", 5), "");
    }
}
