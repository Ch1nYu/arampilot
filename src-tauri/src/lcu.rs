use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::{SinkExt, StreamExt};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
use tokio::sync::{RwLock, broadcast};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

use crate::health::WsSubscription;

/// `accept_trade` error when the LCU took the request but the session never
/// showed the swap resolved: it may still land, so it is not a plain failure.
pub const TRADE_UNCONFIRMED: &str = "LCU 未確認換角已完成";

/// What every LCU call answers when no client is connected.
const NOT_CONNECTED: &str = "LCU not connected";

/// Incoming party invitations. A new one, and a phase change back to `None` /
/// `Lobby`, makes the auto-accept check look again.
pub const RECEIVED_INVITATIONS_URI: &str = "/lol-lobby/v2/received-invitations";

#[derive(Debug, PartialEq, Eq)]
pub enum InvitationAcceptance {
    Accepted,
    NoLongerAvailable,
}

fn invitation_acceptance(status: reqwest::StatusCode) -> Result<InvitationAcceptance, String> {
    match status {
        reqwest::StatusCode::NOT_FOUND => Ok(InvitationAcceptance::NoLongerAvailable),
        status if status.is_success() => Ok(InvitationAcceptance::Accepted),
        status => Err(format!("HTTP error {status}")),
    }
}

/// What one swap-accept route answered.
#[derive(Debug, Clone, Copy)]
enum RouteReply {
    /// Accepted and the session shows the swap resolved.
    Resolved,
    /// Accepted (2xx) but the session never showed it resolved.
    Unconfirmed,
    /// HTTP error status.
    Status(u16),
}

/// Folds the replies of the accept routes, tried in order, into one result.
#[derive(Default)]
struct AcceptRoutes {
    unconfirmed: bool,
    last_status: Option<u16>,
}

impl AcceptRoutes {
    /// `Some` once the outcome is final; `None` to try the next route.
    fn record(&mut self, reply: RouteReply) -> Option<Result<(), String>> {
        match reply {
            RouteReply::Resolved => Some(Ok(())),
            RouteReply::Unconfirmed => {
                self.unconfirmed = true;
                None
            }
            RouteReply::Status(code) => {
                self.last_status = Some(code);
                // 404: this route does not exist on this client build. After an
                // unconfirmed accept, keep going: that one is the real answer.
                if code != 404 && !self.unconfirmed {
                    Some(Err(format!("HTTP error {code}")))
                } else {
                    None
                }
            }
        }
    }

    fn finish(self) -> Result<(), String> {
        // A later route's error must not hide that an earlier one took the request.
        if self.unconfirmed {
            return Err(TRADE_UNCONFIRMED.to_string());
        }
        match self.last_status {
            Some(code) => Err(format!("HTTP error {code}")),
            None => Err("champion-swaps accept endpoint unavailable".to_string()),
        }
    }
}

#[cfg(test)]
mod accept_routes_tests {
    use super::*;

    fn run(replies: &[RouteReply]) -> Result<(), String> {
        let mut outcome = AcceptRoutes::default();
        for &reply in replies {
            if let Some(done) = outcome.record(reply) {
                return done;
            }
        }
        outcome.finish()
    }

    #[test]
    fn test_unconfirmed_accept_is_not_hidden_by_a_later_404() {
        let result = run(&[RouteReply::Unconfirmed, RouteReply::Status(404)]);
        assert_eq!(result, Err(TRADE_UNCONFIRMED.to_string()));
    }

    #[test]
    fn test_unconfirmed_then_resolved_on_the_legacy_route_succeeds() {
        assert_eq!(run(&[RouteReply::Unconfirmed, RouteReply::Resolved]), Ok(()));
    }

    #[test]
    fn test_missing_route_falls_through_and_real_errors_stop() {
        assert_eq!(run(&[RouteReply::Status(404), RouteReply::Resolved]), Ok(()));
        assert_eq!(
            run(&[RouteReply::Status(500), RouteReply::Resolved]),
            Err("HTTP error 500".to_string())
        );
        assert_eq!(
            run(&[RouteReply::Status(404), RouteReply::Status(404)]),
            Err("HTTP error 404".to_string())
        );
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LcuAuth {
    pub port: u16,
    pub token: String,
    pub auth_header: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChampionItem {
    pub id: i32,
    pub name: String,
    pub title: Option<String>,
    pub roles: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChampionMasteryItem {
    #[serde(rename = "championId")]
    pub champion_id: i32,
    #[serde(rename = "championLevel", default)]
    pub champion_level: i32,
    #[serde(rename = "championPoints", default)]
    pub champion_points: i64,
    #[serde(rename = "lastPlayTime", default)]
    pub last_play_time: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LcuEvent {
    pub uri: String,
    #[serde(rename = "eventType")]
    pub event_type: String,
    pub data: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionStatus {
    pub connected: bool,
    pub port: Option<u16>,
    /// Subscribing after a gap may have missed events, so read the phase again
    /// without repeating setup for a new client.
    #[serde(default)]
    pub resync: bool,
}

/// A log line for the backend to emit as `lcu-log`.
#[derive(Debug, Clone)]
pub struct LcuNotice {
    pub kind: &'static str,
    pub title: String,
    pub reason: String,
}

/// Whether a `champion-summary.json` entry is a playable standard champion.
///
/// The asset dump also contains Classic Mode-only duplicates (`Jade_*`, ids
/// starting at 60000), Teamfight Tactics units (`TFT*`) and dummy entries
/// (`id: -1`, alias `None`), which must never reach the champion pool.
pub fn is_valid_standard_champion(item: &serde_json::Value) -> bool {
    let id = match item.get("id").and_then(|v| v.as_i64()) {
        Some(id) => id,
        None => return false,
    };
    if id <= 0 || id >= 10000 {
        return false;
    }

    let name = item
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if name.is_empty() {
        return false;
    }

    let alias = item
        .get("alias")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if alias.starts_with("jade_") || alias.starts_with("tft") || alias == "none" {
        return false;
    }

    item.get("roles")
        .and_then(|v| v.as_array())
        .map(|roles| !roles.is_empty())
        .unwrap_or(false)
}

/// Parse a raw mastery JSON array into sorted, valid standard champion mastery items.
pub fn parse_mastery_items(raw: &serde_json::Value) -> Vec<ChampionMasteryItem> {
    let arr_opt = raw.as_array().or_else(|| {
        raw.get("masteries")
            .and_then(|v| v.as_array())
            .or_else(|| raw.get("championMasteries").and_then(|v| v.as_array()))
    });
    let Some(arr) = arr_opt else {
        return Vec::new();
    };
    let mut items: Vec<ChampionMasteryItem> = arr
        .iter()
        .filter_map(|v| {
            let champion_id = v.get("championId").and_then(|x| x.as_i64())? as i32;
            if !(0 < champion_id && champion_id < 10000) {
                return None;
            }
            let champion_level =
                v.get("championLevel").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let champion_points = v
                .get("championPoints")
                .and_then(|x| x.as_i64())
                .unwrap_or(0);
            let last_play_time = v.get("lastPlayTime").and_then(|x| x.as_i64()).unwrap_or(0);
            Some(ChampionMasteryItem {
                champion_id,
                champion_level,
                champion_points,
                last_play_time,
            })
        })
        .collect();

    items.sort_by(|a, b| {
        b.champion_points
            .cmp(&a.champion_points)
            .then_with(|| b.champion_level.cmp(&a.champion_level))
            .then_with(|| b.last_play_time.cmp(&a.last_play_time))
            .then_with(|| a.champion_id.cmp(&b.champion_id))
    });
    items
}

/// Parse the 2~3 ARAM / Mayhem offered champion card IDs from `/subset-champion-list`.
pub fn parse_subset_champion_list(raw: &serde_json::Value) -> Vec<i32> {
    let Some(arr) = raw.as_array() else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for entry in arr {
        let id_opt = entry
            .as_i64()
            .or_else(|| entry.get("championId").and_then(|v| v.as_i64()))
            .or_else(|| entry.get("id").and_then(|v| v.as_i64()));
        if let Some(raw_id) = id_opt {
            let id = raw_id as i32;
            if id > 0 && id < 10000 && seen.insert(id) {
                out.push(id);
            }
        }
    }
    out
}

/// The logged-in account's identity used to pick which config file is active.
#[derive(Debug, Clone, serde::Serialize)]
pub struct AccountIdentityInfo {
    pub puuid: String,
    /// `gameName#tagLine`, falling back to the legacy `displayName`.
    pub display_name: String,
}

/// Extract the identity from a `current-summoner` payload; `None` without a puuid.
pub fn parse_account_identity(raw: &serde_json::Value) -> Option<AccountIdentityInfo> {
    let puuid = raw
        .get("puuid")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())?;
    let game_name = raw
        .get("gameName")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let tag_line = raw
        .get("tagLine")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let display_name = match (game_name, tag_line) {
        (Some(name), Some(tag)) => format!("{}#{}", name, tag),
        (Some(name), None) => name.to_string(),
        _ => raw
            .get("displayName")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or_default()
            .to_string(),
    };
    Some(AccountIdentityInfo {
        puuid: puuid.to_string(),
        display_name,
    })
}

/// Extract premade party member and friend identifiers (`puuid`s and `summonerId`s),
/// excluding the local player.
pub fn extract_allied_identifiers(
    lobby: Option<&serde_json::Value>,
    friends: Option<&serde_json::Value>,
) -> (
    std::collections::HashSet<String>,
    std::collections::HashSet<i64>,
) {
    let mut puuids = std::collections::HashSet::new();
    let mut summoner_ids = std::collections::HashSet::new();

    let mut local_puuid: Option<String> = None;
    let mut local_summoner_id: Option<i64> = None;

    if let Some(l) = lobby {
        if let Some(local) = l.get("localMember") {
            if let Some(p) = local
                .get("puuid")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                local_puuid = Some(p.to_string());
            }
            if let Some(sid) = local
                .get("summonerId")
                .and_then(|v| v.as_i64())
                .filter(|&id| id > 0)
            {
                local_summoner_id = Some(sid);
            }
        }

        if let Some(members) = l.get("members").and_then(|v| v.as_array()) {
            // Only treat lobby members as premade when there is at least one other member in the party.
            if members.len() > 1 {
                for m in members {
                    if let Some(p) = m
                        .get("puuid")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        puuids.insert(p.to_string());
                    }
                    if let Some(sid) = m
                        .get("summonerId")
                        .and_then(|v| v.as_i64())
                        .filter(|&id| id > 0)
                    {
                        summoner_ids.insert(sid);
                    }
                }
            }
        }
    }

    if let Some(fr_arr) = friends.and_then(|v| v.as_array()) {
        for f in fr_arr {
            if let Some(p) = f
                .get("puuid")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                puuids.insert(p.to_string());
            }
            if let Some(sid) = f
                .get("summonerId")
                .and_then(|v| v.as_i64())
                .filter(|&id| id > 0)
            {
                summoner_ids.insert(sid);
            }
        }
    }

    if let Some(lp) = local_puuid {
        puuids.remove(&lp);
    }
    if let Some(lsid) = local_summoner_id {
        summoner_ids.remove(&lsid);
    }

    (puuids, summoner_ids)
}

/// Resolve an effective queue ID from `/lol-gameflow/v1/session` or `/lol-lobby/v2/lobby`.
///
/// Practice Tool (`gameMode == "PRACTICETOOL"`), Summoner's Rift (`mapId == 11`, `"CLASSIC"`),
/// and other non-Howling-Abyss custom modes often report `queueId: -1` (or `0`). Returning
/// `Some(-1)` instead of `None` lets callers distinguish "known non-ARAM mode" from "unknown".
/// Conversely, Custom Mayhem (`gameMode == "KIWI"`) and Custom Howling Abyss ARAM
/// (`gameMode == "ARAM"` on `mapId == 12`) with `queueId <= 0` are mapped to `3270` / `3200`.
pub fn resolve_queue_id_from_session_or_lobby(
    session: Option<&serde_json::Value>,
    lobby: Option<&serde_json::Value>,
) -> Option<i32> {
    if let Some(s) = session {
        let queue_obj = s.get("gameData").and_then(|gd| gd.get("queue"));
        let qid = queue_obj.and_then(|q| q.get("id")).and_then(|v| v.as_i64());
        let game_mode = queue_obj
            .and_then(|q| q.get("gameMode"))
            .and_then(|v| v.as_str())
            .or_else(|| {
                s.get("map")
                    .and_then(|m| m.get("gameMode"))
                    .and_then(|v| v.as_str())
            })
            .unwrap_or("");
        let map_id = s
            .get("map")
            .and_then(|m| m.get("id"))
            .and_then(|v| v.as_i64())
            .or_else(|| {
                queue_obj
                    .and_then(|q| q.get("mapId"))
                    .and_then(|v| v.as_i64())
            });
        if let Some(resolved) = classify_queue_info(qid, game_mode, map_id) {
            return Some(resolved);
        }
    }

    if let Some(l) = lobby {
        let gc = l.get("gameConfig");
        let qid = gc.and_then(|c| c.get("queueId")).and_then(|v| v.as_i64());
        let game_mode = gc
            .and_then(|c| c.get("gameMode"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let map_id = gc.and_then(|c| c.get("mapId")).and_then(|v| v.as_i64());
        if let Some(resolved) = classify_queue_info(qid, game_mode, map_id) {
            return Some(resolved);
        }
    }

    None
}

/// `gameData.queue.isRanked` from the gameflow session, or `gameConfig.isRanked`
/// from the lobby. Missing fields count as not ranked; the id table in
/// `modes::queue_kind` still catches 420/440.
pub fn queue_is_ranked(session: Option<&serde_json::Value>, lobby: Option<&serde_json::Value>) -> bool {
    let flag = |v: Option<&serde_json::Value>| v.and_then(|v| v.as_bool()).unwrap_or(false);
    flag(session.and_then(|s| s.pointer("/gameData/queue/isRanked")))
        || flag(lobby.and_then(|l| l.pointer("/gameConfig/isRanked")))
}

/// Whether trade `trade_id` is still waiting for an answer in a champ select session.
///
/// `AVAILABLE` means the slot is idle and a new swap can be offered (where a
/// finished trade usually returns to), so it does not count as pending.
pub fn trade_still_pending(session: &serde_json::Value, trade_id: i64) -> bool {
    session
        .get("trades")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter().any(|t| {
                t.get("id").and_then(|v| v.as_i64()) == Some(trade_id)
                    && matches!(
                        t.get("state").and_then(|v| v.as_str()).unwrap_or(""),
                        "RECEIVED" | "SENT" | "PENDING"
                    )
            })
        })
        .unwrap_or(false)
}

/// Whether `/lol-lobby/v2/lobby` describes a custom-game lobby.
///
/// The dev test button may only press "search" in a custom lobby; in a normal
/// lobby that would queue the player (and any party) into a real match.
pub fn lobby_is_custom(lobby: &serde_json::Value) -> bool {
    lobby
        .get("gameConfig")
        .and_then(|c| c.get("isCustom"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

/// Whether `/lol-gameflow/v1/session` belongs to a custom game.
///
/// Quitting champ select outside a custom game is a dodge (queue lockout and
/// LP loss), so the dev quit button refuses unless this is true.
pub fn gameflow_is_custom(session: &serde_json::Value) -> bool {
    session
        .get("gameData")
        .and_then(|g| g.get("isCustomGame"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

fn classify_queue_info(
    qid: Option<i64>,
    game_mode: &str,
    map_id: Option<i64>,
) -> Option<i32> {
    // Summoner's Rift (map 11) or Practice Tool is NEVER ARAM/Mayhem, regardless of custom queueId.
    if game_mode.eq_ignore_ascii_case("PRACTICETOOL")
        || game_mode.eq_ignore_ascii_case("CLASSIC")
        || map_id == Some(11)
    {
        return Some(qid.filter(|&id| id > 0 && id != 450 && id != 2400 && id != 3270).unwrap_or(-1) as i32);
    }

    if let Some(id) = qid
        && id > 0
    {
        return Some(id as i32);
    }

    if game_mode.eq_ignore_ascii_case("KIWI") {
        return Some(3270);
    }
    if game_mode.eq_ignore_ascii_case("ARAM") && map_id == Some(12) {
        return Some(3200);
    }

    if qid.is_some() || !game_mode.is_empty() || map_id.is_some() {
        return Some(-1);
    }

    None
}

pub struct LcuManager {
    auth: Arc<RwLock<Option<LcuAuth>>>,
    http_client: reqwest::Client,
    event_tx: broadcast::Sender<LcuEvent>,
    status_tx: broadcast::Sender<ConnectionStatus>,
    notice_tx: broadcast::Sender<LcuNotice>,
    health: Arc<std::sync::Mutex<crate::health::ConnectionHealth>>,
}

impl Default for LcuManager {
    fn default() -> Self {
        Self::new()
    }
}

impl LcuManager {
    pub fn new() -> Self {
        let http_client = reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .expect("Failed to build HTTP client");

        let (event_tx, _) = broadcast::channel(512);
        let (status_tx, _) = broadcast::channel(64);
        let (notice_tx, _) = broadcast::channel(64);

        Self {
            auth: Arc::new(RwLock::new(None)),
            http_client,
            event_tx,
            status_tx,
            notice_tx,
            health: Arc::new(std::sync::Mutex::new(crate::health::ConnectionHealth::default())),
        }
    }

    pub fn subscribe_notices(&self) -> broadcast::Receiver<LcuNotice> {
        self.notice_tx.subscribe()
    }

    /// Connection state for the settings page.
    pub fn health_snapshot(&self) -> crate::health::HealthSnapshot {
        self.health.lock().unwrap_or_else(|e| e.into_inner()).snapshot()
    }

    fn with_health<T>(&self, f: impl FnOnce(&mut crate::health::ConnectionHealth) -> T) -> T {
        f(&mut self.health.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn notice(&self, kind: &'static str, title: &str, reason: String) {
        let _ = self.notice_tx.send(LcuNotice { kind, title: title.to_string(), reason });
    }

    /// A gap before or after the first subscription can hide gameflow events.
    fn ws_subscribed(&self, port: u16) {
        let (title, reason) = match self.with_health(|h| h.on_ws_subscribed(crate::health::now_ms())) {
            WsSubscription::First => {
                self.notice("sys", "LCU 事件已訂閱", format!("首次訂閱此用戶端（port {port}）"));
                return;
            }
            WsSubscription::AfterFailedAttempt => (
                "LCU 事件首次訂閱成功",
                "先前訂閱尚未建立，重新讀取目前階段".to_string(),
            ),
            WsSubscription::Reconnected => {
                let count = self.health_snapshot().reconnects;
                (
                    "LCU 事件連線已恢復",
                    format!("同一用戶端重新訂閱，重新讀取目前階段（本次啟動第 {count} 次）"),
                )
            }
        };
        let _ = self.status_tx.send(ConnectionStatus {
            connected: true,
            port: Some(port),
            resync: true,
        });
        self.notice("sys", title, reason);
    }

    fn ws_ended(&self, reason: &str) {
        let (was_subscribed, log) = self.with_health(|h| {
            let was_subscribed = h.ws_is_subscribed();
            (was_subscribed, h.on_ws_ended(crate::health::now_ms(), reason))
        });
        if log {
            let title = if was_subscribed { "LCU 事件連線中斷" } else { "LCU 事件連線尚未建立" };
            self.notice("sys", title, reason.to_string());
        }
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<LcuEvent> {
        self.event_tx.subscribe()
    }

    /// Queues `event` for the event handlers as if the client had sent it,
    /// behind any events already waiting.
    pub fn inject_event(&self, event: LcuEvent) {
        let _ = self.event_tx.send(event);
    }

    pub fn subscribe_status(&self) -> broadcast::Receiver<ConnectionStatus> {
        self.status_tx.subscribe()
    }

    pub async fn get_auth(&self) -> Option<LcuAuth> {
        self.auth.read().await.clone()
    }

    pub async fn is_connected(&self) -> bool {
        self.auth.read().await.is_some()
    }

    /// An authorized request to the local LCU API; `None` without a connection.
    async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Option<reqwest::RequestBuilder> {
        let auth = self.auth.read().await.clone()?;
        // Unit tests answer from a plain local socket (`mock_client`).
        let scheme = if cfg!(test) { "http" } else { "https" };
        let url = format!("{scheme}://127.0.0.1:{}{}", auth.port, path);
        let mut req = self
            .http_client
            .request(method, url)
            .header("Authorization", &auth.auth_header);
        if let Some(body) = body {
            req = req.json(body);
        }
        Some(req)
    }

    /// `request` + send: a missing connection or a transport failure is the error.
    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<reqwest::Response, String> {
        let req = self.request(method, path, body).await.ok_or(NOT_CONNECTED)?;
        req.send().await.map_err(|e| e.to_string())
    }

    /// `send` + non-2xx -> `HTTP error <status>`; the body is left to the caller.
    async fn send_ok(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<reqwest::Response, String> {
        let res = self.send(method, path, body).await?;
        if !res.status().is_success() {
            return Err(format!("HTTP error {}", res.status()));
        }
        Ok(res)
    }

    /// `send_ok` for calls whose response body is ignored.
    async fn send_unit(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<(), String> {
        self.send_ok(method, path, body).await.map(|_| ())
    }

    /// GET `path` and parse a successful JSON body.
    async fn get_json(&self, path: &str) -> Result<serde_json::Value, String> {
        let res = self.send_ok(reqwest::Method::GET, path, None).await?;
        res.json().await.map_err(|e| e.to_string())
    }

    /// `get_json` for callers that only care whether the snapshot is usable.
    async fn get_json_opt(&self, path: &str) -> Option<serde_json::Value> {
        let res = self.request(reqwest::Method::GET, path, None).await?;
        let res = res.send().await.ok()?;
        if !res.status().is_success() {
            return None;
        }
        res.json().await.ok()
    }

    /// Fail up front where a `None` snapshot would otherwise hide the missing client.
    async fn ensure_connected(&self) -> Result<(), String> {
        if self.auth.read().await.is_none() {
            return Err(NOT_CONNECTED.to_string());
        }
        Ok(())
    }

    /// Detect LCU credentials from process cmdline or lockfile
    pub fn detect_auth() -> Option<LcuAuth> {
        // Method 1: Process inspection (fastest, works anywhere)
        // The exe path stays readable for an elevated client even when its
        // command line is not, and it points at the lockfile of any install path.
        //
        // This runs every 2s for the whole life of the app, so it lists process
        // names only (one system call) and reads the command line and exe path
        // of the League processes alone. Reading them for every process opens
        // each one and cost ~27 ms of CPU per scan on a 350-process desktop.
        static SCAN: LazyLock<Mutex<System>> = LazyLock::new(|| Mutex::new(System::new()));
        static PORT_RE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"--app-port=(\d+)").unwrap());
        static TOKEN_RE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"--remoting-auth-token=([\w-]+)").unwrap());

        let mut sys = SCAN.lock().unwrap_or_else(|e| e.into_inner());
        let league_pids = scan_processes_named(&mut sys, is_league_client_process);
        // The window watch needs the Ux PID to tell the client's restores apart.
        let ux_pid = league_pids
            .iter()
            .find(|pid| {
                sys.process(**pid)
                    .is_some_and(|p| p.name().to_string_lossy().eq_ignore_ascii_case("LeagueClientUx.exe"))
            })
            .map_or(0, |pid| pid.as_u32());
        crate::client_window::set_ux_pid(ux_pid);

        for process in league_pids.iter().filter_map(|pid| sys.process(*pid)) {
            let name = process.name().to_string_lossy();
            if name.eq_ignore_ascii_case("LeagueClientUx.exe") {
                let cmd: Vec<String> = process
                    .cmd()
                    .iter()
                    .map(|s| s.to_string_lossy().to_string())
                    .collect();
                let cmd_str = cmd.join(" ");

                let port_match = PORT_RE.captures(&cmd_str);
                let token_match = TOKEN_RE.captures(&cmd_str);

                if let (Some(pm), Some(tm)) = (port_match, token_match)
                    && let Ok(port) = pm.get(1).unwrap().as_str().parse::<u16>()
                {
                    let token = tm.get(1).unwrap().as_str().to_string();
                    let raw = format!("riot:{}", token);
                    let auth_header = format!("Basic {}", BASE64.encode(raw.as_bytes()));
                    return Some(LcuAuth {
                        port,
                        token,
                        auth_header,
                    });
                }
            }
        }

        // Method 2: the lockfile next to a running client, then common install paths.
        // A lockfile survives a crash, so its PID must be proven alive first.
        let mut candidates: Vec<std::path::PathBuf> = league_pids
            .iter()
            .filter_map(|pid| sys.process(*pid))
            .filter_map(|p| p.exe().and_then(|exe| exe.parent()).map(|dir| dir.join("lockfile")))
            .collect();
        for path in [
            r"C:\Riot Games\League of Legends\lockfile",
            r"D:\Riot Games\League of Legends\lockfile",
            r"E:\Riot Games\League of Legends\lockfile",
            r"D:\League of Legends\lockfile",
            r"E:\League of Legends\lockfile",
        ] {
            let path = std::path::PathBuf::from(path);
            if !candidates.contains(&path) {
                candidates.push(path);
            }
        }

        let league_u32_pids: Vec<u32> = league_pids.iter().map(|pid| pid.as_u32()).collect();
        for path in &candidates {
            if let Ok(content) = fs::read_to_string(path)
                && let Some(auth) = parse_lockfile_for_pids(&content, &league_u32_pids)
            {
                return Some(auth);
            }
        }

        None
    }

    /// Fetch all champion summaries in Traditional Chinese from local LCU assets
    pub async fn fetch_champions(&self) -> Result<Vec<ChampionItem>, String> {
        let path = "/lol-game-data/assets/v1/champion-summary.json";
        let res = self.send_ok(reqwest::Method::GET, path, None).await?;
        let raw: Vec<serde_json::Value> = res.json().await.map_err(|e| e.to_string())?;
        let mut list = Vec::new();

        for item in raw {
            if !is_valid_standard_champion(&item) {
                continue;
            }
            let id = item.get("id").and_then(|v| v.as_i64()).unwrap_or(-1) as i32;
            let name = item
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let title = item
                .get("title")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let roles = item.get("roles").and_then(|v| v.as_array()).map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            });
            list.push(ChampionItem {
                id,
                name,
                title,
                roles,
            });
        }

        // Sort alphabetically by name
        list.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(list)
    }

    /// Fetch a raw asset (e.g. icon PNG bytes) from the local client (`GET path`).
    pub async fn fetch_asset(&self, path: &str) -> Result<Vec<u8>, String> {
        let res = self.send_ok(reqwest::Method::GET, path, None).await?;
        res.bytes().await.map(|b| b.to_vec()).map_err(|e| e.to_string())
    }

    /// Fetch the client's current build version (`GET /system/v1/builds`).
    pub async fn fetch_build_version(&self) -> Option<String> {
        let raw = self.get_json_opt("/system/v1/builds").await?;
        raw.get("version")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
    }

    /// Accept ready check
    pub async fn accept_ready_check(&self) -> Result<(), String> {
        let path = "/lol-matchmaking/v1/ready-check/accept";
        self.send_unit(reqwest::Method::POST, path, None).await
    }

    /// Decline the ready check (the player's own button on the accept panel).
    pub async fn decline_ready_check(&self) -> Result<(), String> {
        self.send_unit(reqwest::Method::POST, "/lol-matchmaking/v1/ready-check/decline", None)
            .await
    }

    /// Minimize the League client window (the client pops itself up on a ready check).
    pub async fn minimize_client(&self) -> Result<(), String> {
        self.send_unit(reqwest::Method::POST, "/riotclient/ux-minimize", None).await
    }

    /// Show the League client window ("Shows the ux process if it exists;
    /// create and show if it does not."); only on the player's request.
    pub async fn show_client(&self) -> Result<(), String> {
        self.send_unit(reqwest::Method::POST, "/riotclient/ux-show", None).await
    }

    /// Champions the local player may play in this champ select
    /// (`/lol-champ-select/v1/pickable-champion-ids`); `None` when LCU has none.
    pub async fn fetch_pickable_champion_ids(&self) -> Option<Vec<i32>> {
        let value = self
            .get_json_opt("/lol-champ-select/v1/pickable-champion-ids")
            .await?;
        Some(
            value
                .as_array()?
                .iter()
                .filter_map(|v| v.as_i64())
                .map(|id| id as i32)
                .collect(),
        )
    }

    /// Swap with champion on ARAM bench.
    ///
    /// Both arms carry `HTTP <status>` plus the response body, so a swap LCU
    /// accepts but never applies can be diagnosed from the log.
    pub async fn swap_bench(&self, champion_id: i32) -> Result<String, String> {
        let path = format!("/lol-champ-select/v1/session/bench/swap/{}", champion_id);
        let (status, reply) = self.send_with_reply(&path).await?;
        if status.is_success() {
            return Ok(reply);
        }
        if status == reqwest::StatusCode::NOT_FOUND {
            let fallback = format!(
                "/lol-lobby-team-builder/champ-select/v1/session/bench/swap/{}",
                champion_id
            );
            let (status, reply) = self.send_with_reply(&fallback).await?;
            let reply = format!("（備用路徑）{}", reply);
            return if status.is_success() { Ok(reply) } else { Err(reply) };
        }
        Err(reply)
    }

    /// POST without a body; returns the status and `HTTP <status>, 回應：<body>`.
    async fn send_with_reply(&self, path: &str) -> Result<(reqwest::StatusCode, String), String> {
        self.post_with_reply(path, None).await
    }

    async fn post_with_reply(
        &self,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<(reqwest::StatusCode, String), String> {
        let res = self.send(reqwest::Method::POST, path, body).await?;
        let status = res.status();
        let body = res.text().await.unwrap_or_default();
        Ok((status, format_http_reply(status.as_u16(), &body)))
    }

    /// One request for `social.rs`, with the client's status and body kept as they
    /// are. Transport errors are not passed on: their text holds the URL, and
    /// some of those paths contain a puuid.
    async fn social_call(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<crate::social::Reply, crate::social::CallError> {
        use crate::social::{CallError, Reply};
        let req = self.request(method, path, body).await.ok_or(CallError::NotConnected)?;
        let res = req.send().await.map_err(|_| CallError::NoResponse)?;
        let status = res.status().as_u16();
        let text = res.text().await.unwrap_or_default();
        Ok(Reply { status, body: serde_json::from_str(&text).unwrap_or_default() })
    }

    /// Set our summoner spells (`spell1Id` = D, `spell2Id` = F) during champion select.
    pub async fn set_summoner_spells(&self, spell1_id: i32, spell2_id: i32) -> Result<(), String> {
        let path = "/lol-champ-select/v1/session/my-selection";
        let payload = serde_json::json!({
            "spell1Id": spell1_id,
            "spell2Id": spell2_id
        });
        let res = self
            .send(reqwest::Method::PATCH, path, Some(&payload))
            .await?;
        if res.status().is_success() {
            return Ok(());
        }
        if res.status() == reqwest::StatusCode::NOT_FOUND {
            let fallback = "/lol-lobby-team-builder/champ-select/v1/session/my-selection";
            return self
                .send_unit(reqwest::Method::PATCH, fallback, Some(&payload))
                .await;
        }
        Err(format!("HTTP error {}", res.status()))
    }

    /// Fetch the local player's champion mastery list sorted by mastery points descending.
    pub async fn fetch_champion_mastery(&self) -> Result<Vec<ChampionMasteryItem>, String> {
        self.ensure_connected().await?;
        let primary = "/lol-champion-mastery/v1/local-player/champion-mastery";
        if let Some(raw) = self.get_json_opt(primary).await {
            return Ok(parse_mastery_items(&raw));
        }

        // Fallback via current-summoner -> collections champion-mastery (for older client builds)
        let summoner_path = "/lol-summoner/v1/current-summoner";
        let Some(summoner_json) = self.get_json_opt(summoner_path).await else {
            return Ok(Vec::new());
        };
        let Some(summoner_id) = summoner_json.get("summonerId").and_then(|v| v.as_i64()) else {
            return Ok(Vec::new());
        };

        let fallback = format!(
            "/lol-collections/v1/inventories/{}/champion-mastery",
            summoner_id
        );
        let fb_res = self.send(reqwest::Method::GET, &fallback, None).await?;
        if !fb_res.status().is_success() {
            return Ok(Vec::new());
        }
        let raw: serde_json::Value = fb_res.json().await.map_err(|e| e.to_string())?;
        Ok(parse_mastery_items(&raw))
    }

    /// Fetch the logged-in account (`GET /lol-summoner/v1/current-summoner`).
    pub async fn fetch_current_summoner(&self) -> Option<serde_json::Value> {
        self.get_json_opt("/lol-summoner/v1/current-summoner").await
    }

    /// Fetch the current ReadyCheck state (`GET /lol-matchmaking/v1/ready-check`).
    pub async fn fetch_ready_check(&self) -> Option<serde_json::Value> {
        self.get_json_opt("/lol-matchmaking/v1/ready-check").await
    }

    /// Fetch the 2~3 offered ARAM / Mayhem champion cards (`GET /lol-lobby-team-builder/champ-select/v1/subset-champion-list`).
    pub async fn fetch_subset_champion_list(&self) -> Result<Vec<i32>, String> {
        let path = "/lol-lobby-team-builder/champ-select/v1/subset-champion-list";
        let raw = self.get_json(path).await?;
        Ok(parse_subset_champion_list(&raw))
    }

    /// Fetch premade party member and friend identifiers (`puuid`s and `summonerId`s).
    pub async fn fetch_allied_friend_identifiers(
        &self,
    ) -> (
        std::collections::HashSet<String>,
        std::collections::HashSet<i64>,
    ) {
        let lobby_val = self.get_json_opt("/lol-lobby/v2/lobby").await;
        let friends_val = self.get_json_opt("/lol-chat/v1/friends").await;

        extract_allied_identifiers(lobby_val.as_ref(), friends_val.as_ref())
    }

    /// Complete our own champion pick action (initial reveal card selection)
    pub async fn select_champion_card(
        &self,
        action_id: i64,
        champion_id: i32,
    ) -> Result<(), String> {
        let path = format!("/lol-champ-select/v1/session/actions/{}", action_id);
        let payload = serde_json::json!({
            "championId": champion_id,
            "completed": true
        });

        self.send_unit(reqwest::Method::PATCH, &path, Some(&payload))
            .await
    }

    /// Resolve the queue id of the ongoing gameflow session or lobby (450 = ARAM, 2400/3270 = Mayhem, -1 = non-ARAM custom/Practice Tool)
    pub async fn fetch_current_queue_id(&self) -> Option<i32> {
        self.fetch_current_queue().await.id
    }

    /// Queue id plus the ranked flag, from the gameflow session (lobby as fallback).
    pub async fn fetch_current_queue(&self) -> crate::modes::QueueInfo {
        let session_val = self.get_json_opt("/lol-gameflow/v1/session").await;
        let session_ranked = queue_is_ranked(session_val.as_ref(), None);
        if let Some(qid) = resolve_queue_id_from_session_or_lobby(session_val.as_ref(), None) {
            return crate::modes::QueueInfo { id: Some(qid), is_ranked: session_ranked };
        }

        // Fallback to `/lol-lobby/v2/lobby` when sitting in Lobby / Matchmaking / ReadyCheck
        let lobby_val = self.get_json_opt("/lol-lobby/v2/lobby").await;
        crate::modes::QueueInfo {
            id: resolve_queue_id_from_session_or_lobby(None, lobby_val.as_ref()),
            is_ranked: session_ranked || queue_is_ranked(None, lobby_val.as_ref()),
        }
    }

    /// Fetch the live champ-select session snapshot
    pub async fn fetch_champ_select_session(&self) -> Result<serde_json::Value, String> {
        self.get_json("/lol-champ-select/v1/session").await
    }

    /// Fetch the current gameflow phase (e.g. "ChampSelect", "InProgress")
    pub async fn fetch_gameflow_phase(&self) -> Option<String> {
        self.get_json_opt("/lol-gameflow/v1/gameflow-phase")
            .await?
            .as_str()
            .map(|s| s.to_string())
    }

    /// Accept trade with teammate.
    ///
    /// Riot renamed the swap API in recent client builds: `session/trades/{id}` no longer
    /// exists and the live route is `session/champion-swaps/{id}`. Both the new
    /// lobby-team-builder route and the legacy one are tried.
    pub async fn accept_trade(&self, trade_id: i64) -> Result<(), String> {
        let mut outcome = AcceptRoutes::default();
        for base in [
            "/lol-lobby-team-builder/champ-select/v1/session/champion-swaps",
            "/lol-champ-select/v1/session/champion-swaps",
        ] {
            let path = format!("{}/{}/accept", base, trade_id);
            let res = self.send(reqwest::Method::POST, &path, None).await?;
            let reply = if res.status().is_success() {
                // The endpoint answers 204 even for an unknown swap id, so confirm the
                // swap really left the pending list before reporting success.
                if self.swap_resolved(trade_id).await {
                    RouteReply::Resolved
                } else {
                    RouteReply::Unconfirmed
                }
            } else {
                RouteReply::Status(res.status().as_u16())
            };
            if let Some(done) = outcome.record(reply) {
                return done;
            }
        }
        outcome.finish()
    }

    /// True when the swap is no longer pending (accepted or removed from the list).
    pub async fn swap_resolved(&self, trade_id: i64) -> bool {
        // The session can lag the 204 by a few hundred ms: poll for ~1s.
        for attempt in 0..7 {
            let Ok(session) = self.fetch_champ_select_session().await else {
                // Cannot verify (no session): assume it worked rather than blocking the flow.
                return true;
            };
            if !trade_still_pending(&session, trade_id) {
                return true;
            }
            if attempt < 6 {
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        }
        false
    }

    /// Decline trade with teammate (see `accept_trade` for the endpoint history).
    pub async fn decline_trade(&self, trade_id: i64) -> Result<(), String> {
        let mut last_error = String::from("champion-swaps decline endpoint unavailable");
        for base in [
            "/lol-lobby-team-builder/champ-select/v1/session/champion-swaps",
            "/lol-champ-select/v1/session/champion-swaps",
        ] {
            let path = format!("{}/{}/decline", base, trade_id);
            let res = self.send(reqwest::Method::POST, &path, None).await?;
            if res.status().is_success() {
                return Ok(());
            }
            last_error = format!("HTTP error {}", res.status());
            if res.status() != reqwest::StatusCode::NOT_FOUND {
                return Err(last_error);
            }
        }
        Err(last_error)
    }

    /// Start a 1-player Custom Mayhem (queue 3270) champ-select session for quick testing.
    pub async fn start_custom_test_session(&self) -> Result<(), String> {
        self.ensure_connected().await?;
        // An existing lobby must be a custom one: pressing search in a normal
        // lobby would queue the player (and their party) into a real match.
        let lobby = self.get_json_opt("/lol-lobby/v2/lobby").await;
        if let Some(lobby) = lobby.as_ref()
            && !lobby_is_custom(lobby)
        {
            return Err("目前在一般大廳，為避免誤排進正式對戰已取消；請先離開大廳再測試".to_string());
        }

        if lobby.is_none() {
            let create_payload = serde_json::json!({
                "queueId": 3270,
                "isCustom": true,
                "customGameLobby": {
                    "lobbyName": "ARAMPilot Test",
                    "lobbyPassword": "",
                    "configuration": {
                        "mapId": 12,
                        "gameMode": "KIWI",
                        "gameTypeConfig": { "id": 21 },
                        "spectatorPolicy": "NotAllowed",
                        "teamSize": 5
                    }
                }
            });
            if let Some(req) = self
                .request(reqwest::Method::POST, "/lol-lobby/v2/lobby", Some(&create_payload))
                .await
            {
                let _ = req.send().await;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        let search = "/lol-lobby/v2/lobby/matchmaking/search";
        self.send_unit(reqwest::Method::POST, search, None).await
    }

    /// Quit an active custom champ-select session back to the lobby without launching the game.
    pub async fn quit_custom_champ_select(&self) -> Result<(), String> {
        self.ensure_connected().await?;
        // Leaving a matchmade champ select is a dodge; only custom games are safe.
        let flow = self.get_json_opt("/lol-gameflow/v1/session").await;
        if !flow.as_ref().is_some_and(gameflow_is_custom) {
            return Err("只能退出自訂房的選角；正式對戰退出等於 dodge，已取消".to_string());
        }
        let path = "/lol-lobby-team-builder/champ-select/v1/session/quit";
        self.send_unit(reqwest::Method::POST, path, None).await
    }
    /// Skip the post-game stats screen and return the party to the lobby.
    pub async fn play_again(&self) -> Result<(), String> {
        self.ensure_connected().await?;
        self.send_unit(reqwest::Method::POST, "/lol-lobby/v2/play-again", None)
            .await
    }

    /// Start matchmaking for the current lobby (only the party leader can).
    pub async fn start_matchmaking_search(&self) -> Result<(), String> {
        self.ensure_connected().await?;
        self.send_unit(reqwest::Method::POST, "/lol-lobby/v2/lobby/matchmaking/search", None)
            .await
    }

    /// Current lobby snapshot; `None` when no client is connected or no lobby exists.
    pub async fn fetch_lobby(&self) -> Option<serde_json::Value> {
        self.get_json_opt("/lol-lobby/v2/lobby").await
    }

    /// Pending party invitations (`invitationId`, sender, `state`, `timestamp`).
    pub async fn fetch_received_invitations(&self) -> Option<serde_json::Value> {
        self.get_json_opt(RECEIVED_INVITATIONS_URI).await
    }

    /// `/lol-chat/v1/friends`: `puuid`, `summonerId`, `gameName`, `gameTag`, `groupName`.
    pub async fn fetch_friends(&self) -> Option<serde_json::Value> {
        self.get_json_opt("/lol-chat/v1/friends").await
    }

    /// `/lol-chat/v1/friend-groups`: `id`, `name`, `priority`.
    pub async fn fetch_friend_groups(&self) -> Option<serde_json::Value> {
        self.get_json_opt("/lol-chat/v1/friend-groups").await
    }

    /// Accept one party invitation by its `invitationId`.
    pub async fn accept_invitation(&self, id: &str) -> Result<InvitationAcceptance, String> {
        self.ensure_connected().await?;
        // The id goes into the path, so anything that could change the path
        // (a `/`, a query, a percent escape) is refused instead of sent.
        let valid = !id.is_empty()
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-');
        if !valid {
            return Err(format!("無效的邀請 ID：{id}"));
        }
        let path = format!("{}/{}/accept", RECEIVED_INVITATIONS_URI, id);
        let response = self.send(reqwest::Method::POST, &path, None).await?;
        invitation_acceptance(response.status())
    }

    /// `/lol-gameflow/v1/session`; its `gameData` lists both teams with premade groups.
    pub async fn fetch_gameflow_session(&self) -> Option<serde_json::Value> {
        self.get_json_opt("/lol-gameflow/v1/session").await
    }

    /// The current player's recent games, newest first; each game lists only that player.
    pub async fn fetch_match_history(&self) -> Option<serde_json::Value> {
        self.get_json_opt("/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=20")
            .await
    }

    /// One game with every participant; `None` when the client does not know it
    /// (only the ~20 games [`Self::fetch_match_history`] lists are kept).
    pub async fn fetch_game(&self, game_id: i64) -> Option<serde_json::Value> {
        self.get_json_opt(&format!("/lol-match-history/v1/games/{game_id}"))
            .await
    }

    /// [`Self::fetch_game`] for a game outside the recent list: tells "the client
    /// has no such game" (404) apart from a request that failed.
    pub async fn lookup_game(&self, game_id: i64) -> crate::match_history::GameLookup {
        use crate::match_history::{GameLookup, classify_game_lookup};
        let path = format!("/lol-match-history/v1/games/{game_id}");
        let Some(req) = self.request(reqwest::Method::GET, &path, None).await else {
            return GameLookup::Failed(NOT_CONNECTED.to_string());
        };
        let res = match req.send().await {
            Ok(res) => res,
            Err(e) => return GameLookup::Failed(e.to_string()),
        };
        let status = res.status().as_u16();
        let body = if res.status().is_success() { res.json().await.ok() } else { None };
        classify_game_lookup(status, body, game_id)
    }

    /// Honor ballot of the just-finished game; `None` when unavailable
    /// (the ballot only exists between the end of the game and `play_again`).
    pub async fn fetch_honor_ballot(&self) -> Option<serde_json::Value> {
        self.get_json_opt("/lol-honor-v2/v1/ballot").await
    }

    /// Honor one player on the current ballot (`summonerId` is a u64: it does
    /// not fit an i32).
    pub async fn honor_player(
        &self,
        summoner_id: u64,
        puuid: &str,
        game_id: i64,
    ) -> Result<String, String> {
        self.ensure_connected().await?;
        // Clients with `honorEndpointsV2Enabled` (2026-11) only record honors
        // sent here; the legacy endpoint below answers 200
        // "failed_to_contact_honor_server". Fall back to it only when this
        // endpoint is missing (an older client).
        let v3 = serde_json::json!({ "recipientPuuid": puuid, "honorType": "HEART" });
        let (status, reply) = self.post_with_reply("/lol-honor/v1/honor", Some(&v3)).await?;
        if status != reqwest::StatusCode::NOT_FOUND {
            return if status.is_success() { Ok(reply) } else { Err(reply) };
        }
        let payload = serde_json::json!({
            "summonerId": summoner_id,
            "puuid": puuid,
            "honorType": "HEART",
            "gameId": game_id,
        });
        // Both arms carry `HTTP <status>` and the body, for the log.
        let (status, reply) = self
            .post_with_reply("/lol-honor-v2/v1/honor-player", Some(&payload))
            .await?;
        if status.is_success() { Ok(reply) } else { Err(reply) }
    }

    /// Name of the post-game screen the client is showing; `None` when the
    /// request fails, `Some("")` when there is none.
    pub async fn fetch_pre_end_sequence_event(&self) -> Option<String> {
        self.get_json_opt("/lol-pre-end-of-game/v1/currentSequenceEvent")
            .await
            .map(|v| v.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string())
    }

    /// Close one post-game screen, the same as its confirm button.
    pub async fn complete_pre_end_sequence_event(&self, name: &str) -> Result<String, String> {
        self.ensure_connected().await?;
        let path = format!("/lol-pre-end-of-game/v1/complete/{}", name);
        let (status, reply) = self.post_with_reply(&path, None).await?;
        if status.is_success() { Ok(reply) } else { Err(reply) }
    }

    pub async fn send_chat_message(&self, chat_id: &str, body: &str) -> Result<(), String> {
        let path = format!("/lol-chat/v1/conversations/{}/messages", chat_id);
        let payload = serde_json::json!({
            "body": body,
            "type": "chat"
        });
        self.send_unit(reqwest::Method::POST, &path, Some(&payload))
            .await
    }

    /// Start the background watcher loop
    pub fn start_watcher(self: Arc<Self>) {
        tauri::async_runtime::spawn(async move {
            let mut websocket = None;
            loop {
                let detected = Self::detect_auth();
                self.update_client_auth(detected.as_ref(), &mut websocket).await;
                if let Some(auth) = detected
                    && websocket.as_ref().is_none_or(JoinHandle::is_finished)
                {
                    let manager = Arc::clone(&self);
                    websocket = Some(tokio::spawn(async move {
                        manager.run_websocket(auth).await;
                    }));
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }

    async fn update_client_auth(
        &self,
        detected: Option<&LcuAuth>,
        websocket: &mut Option<JoinHandle<()>>,
    ) {
        let current = self.get_auth().await;
        let old_port = current.as_ref().map(|auth| auth.port);
        let new_port = detected.map(|auth| auth.port);
        if old_port == new_port
            && current.as_ref().map(|auth| &auth.token) == detected.map(|auth| &auth.token)
        {
            return;
        }

        // The previous stream must stop before it can record a late subscription
        // or disconnect against the next client's health state.
        if let Some(old_socket) = websocket.take() {
            old_socket.abort();
            let _ = old_socket.await;
        }

        *self.auth.write().await = detected.cloned();
        let now = crate::health::now_ms();
        if let Some(port) = new_port {
            self.with_health(|h| h.on_auth(port, now));
            let reason = match old_port {
                None => format!("首次偵測或用戶端重新出現（port {port}），將同步目前階段"),
                Some(old) if old != port => format!("用戶端連接埠由 {old} 換成 {port}，將同步目前階段"),
                Some(_) => format!("同一連接埠的用戶端認證已更新（port {port}），將同步目前階段"),
            };
            self.notice("sys", "LCU 已成功連線", reason);
        } else {
            self.with_health(|h| h.on_client_gone(now));
            self.notice("sys", "與 LCU 斷開連線", "目前偵測不到用戶端認證，等待重新出現".to_string());
        }
        let _ = self.status_tx.send(ConnectionStatus {
            connected: new_port.is_some(),
            port: new_port,
            resync: false,
        });
    }

    /// Run the persistent WebSocket listener to receive LCU events
    async fn run_websocket(&self, auth: LcuAuth) {
        self.run_websocket_with_timeouts(auth, WS_CONNECT_TIMEOUT, WS_SUBSCRIBE_TIMEOUT)
            .await;
    }

    async fn run_websocket_with_timeouts(
        &self,
        auth: LcuAuth,
        connect_timeout: Duration,
        subscribe_timeout: Duration,
    ) {
        let reason = self
            .run_websocket_inner(auth, connect_timeout, subscribe_timeout)
            .await;
        self.ws_ended(&reason);
    }

    async fn run_websocket_inner(
        &self,
        auth: LcuAuth,
        connect_timeout: Duration,
        subscribe_timeout: Duration,
    ) -> String {
        let ws_url = format!("wss://127.0.0.1:{}/", auth.port);

        let mut request = match ws_url.as_str().into_client_request() {
            Ok(r) => r,
            Err(e) => return format!("WebSocket 網址無效：{e}"),
        };

        if let Ok(val) = HeaderValue::from_str(&auth.auth_header) {
            request.headers_mut().insert("Authorization", val);
        }

        let mut tls_builder = native_tls::TlsConnector::builder();
        tls_builder.danger_accept_invalid_certs(true);
        let connector = match tls_builder.build() {
            Ok(c) => tokio_tungstenite::Connector::NativeTls(c),
            Err(e) => return format!("建立 TLS 連線失敗：{e}"),
        };

        let connect_result = tokio::time::timeout(
            connect_timeout,
            tokio_tungstenite::connect_async_tls_with_config(
                request,
                None,
                false,
                Some(connector),
            ),
        )
        .await;

        match connect_result {
            Ok(Ok((mut ws_stream, _))) => {
                // Subscribe to all JSON API events: [5, "OnJsonApiEvent"]
                let sub_msg = serde_json::json!([5, "OnJsonApiEvent"]).to_string();
                match tokio::time::timeout(
                    subscribe_timeout,
                    ws_stream.send(Message::Text(sub_msg.into())),
                )
                .await
                {
                    Ok(Ok(())) => self.ws_subscribed(auth.port),
                    Ok(Err(e)) => return format!("訂閱 LCU 事件失敗：{e}"),
                    Err(_) => return "訂閱 LCU 事件逾時".to_string(),
                }

                let mut postgame_events = PostgameEvents::default();
                while let Some(msg_result) = ws_stream.next().await {
                    match msg_result {
                        Ok(Message::Text(txt)) => {
                            // Text format is: [8, "OnJsonApiEvent", { uri: "...", data: ..., eventType: "..." }]
                            if let Ok(serde_json::Value::Array(arr)) =
                                serde_json::from_str::<serde_json::Value>(&txt)
                                && arr.len() >= 3
                                && arr[0].as_i64() == Some(8)
                                && let Ok(event) =
                                    serde_json::from_value::<LcuEvent>(arr[2].clone())
                            {
                                if let Some(reason) =
                                    postgame_events.observe(&event, std::time::Instant::now())
                                {
                                    self.notice("sys", "賽後 LCU 事件", reason);
                                }
                                if is_forwarded_event_uri(&event.uri) {
                                    let _ = self.event_tx.send(event);
                                }
                            }
                        }
                        Ok(Message::Close(_)) => return "用戶端關閉了事件連線".to_string(),
                        Err(e) => return format!("事件連線錯誤：{e}"),
                        _ => {}
                    }
                }
                "事件連線結束".to_string()
            }
            Ok(Err(e)) => format!("連不上 LCU 事件連線：{e}"),
            Err(_) => format!("連線 LCU 事件逾時（port {}）", auth.port),
        }
    }
}

const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const WS_SUBSCRIBE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Default)]
struct PostgameEvents {
    end_seen: bool,
    started: Option<std::time::Instant>,
    recorded: std::collections::HashSet<(String, &'static str)>,
}

impl PostgameEvents {
    fn observe(&mut self, event: &LcuEvent, now: std::time::Instant) -> Option<String> {
        if event.uri == "/lol-gameflow/v1/gameflow-phase" {
            let at_end = event.data.as_str() == Some("EndOfGame");
            if at_end && !self.end_seen {
                self.started = Some(now);
                self.recorded.clear();
            }
            self.end_seen = at_end;
            return None;
        }
        if now.duration_since(self.started?) >= Duration::from_secs(60) {
            return None;
        }
        let event_type = match event.event_type.as_str() {
            "Create" => "Create",
            "Update" => "Update",
            "Delete" => "Delete",
            _ => return None,
        };
        let uri = postgame_log_uri(&event.uri)?;
        self.recorded
            .insert((uri.clone(), event_type))
            .then(|| format!("{uri} · {event_type}"))
    }
}

fn postgame_log_uri(uri: &str) -> Option<String> {
    const PREFIXES: &[&str] = &[
        "/lol-pre-end-of-game",
        "/lol-end-of-game",
        "/lol-champion-mastery",
        "/lol-rewards",
        "/lol-player-messaging",
        "/lol-missions",
        "/lol-challenges",
        "/riotclient/ux-state",
    ];
    let path = uri.split(['?', '#']).next()?;
    if path == UX_STATE_REQUEST_URI { return None; }
    let (prefix, suffix) = PREFIXES.iter().find_map(|prefix| {
        let suffix = path.strip_prefix(prefix)?;
        (suffix.is_empty() || suffix.starts_with('/')).then_some((*prefix, suffix))
    })?;
    // Path parameters can contain account IDs or opaque tokens. Keep only
    // registered resource names and version segments, including in nested URIs.
    let mut safe = prefix.to_string();
    for segment in suffix.split('/').skip(1).take(8) {
        safe.push('/');
        safe.push_str(match segment {
            "v1" | "v2" | "v3" | "currentSequenceEvent" | "sequence" | "complete"
            | "state" | "stats" | "eog-stats-block" | "gameclient-eog-stats"
            | "champion-mastery" | "mastery" | "milestone" | "milestones"
            | "reward" | "rewards" | "notification" | "notifications"
            | "grant" | "grants" | "missions" | "challenges" | "request"
            | "summary" | "updates" | "progress" | "local-player" => segment,
            _ => "{redacted}",
        });
    }
    Some(safe)
}

#[cfg(test)]
mod postgame_event_tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn records_only_once_per_event_type_in_each_postgame_window() {
        let mut recorder = PostgameEvents::default();
        let start = Instant::now();
        let mut reward = LcuEvent {
            uri: "/lol-rewards/v1/grants/123456?token=private".into(),
            event_type: "Create".into(),
            data: serde_json::json!({"private": "payload"}),
        };
        let mut phase = LcuEvent {
            uri: "/lol-gameflow/v1/gameflow-phase".into(),
            event_type: "Update".into(),
            data: serde_json::json!("EndOfGame"),
        };
        assert!(recorder.observe(&reward, start).is_none());
        recorder.observe(&phase, start);
        assert_eq!(
            recorder.observe(&reward, start).as_deref(),
            Some("/lol-rewards/v1/grants/{redacted} · Create")
        );
        assert!(recorder.observe(&reward, start).is_none());
        phase.data = serde_json::json!("Lobby");
        recorder.observe(&phase, start + Duration::from_secs(1));
        reward.event_type = "Update".into();
        assert!(recorder.observe(&reward, start + Duration::from_secs(59)).is_some());
        reward.event_type = "Delete".into();
        assert!(recorder.observe(&reward, start + Duration::from_secs(60)).is_none());
        phase.data = serde_json::json!("EndOfGame");
        recorder.observe(&phase, start + Duration::from_secs(70));
        assert!(recorder.observe(&reward, start + Duration::from_secs(70)).is_some());
    }

    #[test]
    fn filters_to_resource_boundaries_and_redacts_unknown_path_segments() {
        assert_eq!(postgame_log_uri("/lol-rewards-extra/v1"), None);
        assert_eq!(postgame_log_uri("/lol-summoner/v1/current-summoner"), None);
        assert_eq!(
            postgame_log_uri("/lol-player-messaging/v1/notification/player-name#tag").as_deref(),
            Some("/lol-player-messaging/v1/notification/{redacted}")
        );
        assert_eq!(
            postgame_log_uri(UX_STATE_REQUEST_URI),
            None
        );
    }
}

/// Parse a League lockfile (`name:pid:port:token:protocol`) only when its PID
/// belongs to a currently running League Client process. Checking `league_pids`
/// stops a stale lockfile left behind after a crash or forced reboot from
/// matching an unrelated process that reused the same PID.
pub fn parse_lockfile_for_pids(content: &str, league_pids: &[u32]) -> Option<LcuAuth> {
    let parts: Vec<&str> = content.trim().split(':').collect();
    if parts.len() < 5 {
        return None;
    }
    let pid = parts[1].trim().parse::<u32>().ok()?;
    if !league_pids.contains(&pid) {
        return None;
    }
    let port = parts[2].trim().parse::<u16>().ok()?;
    let token = parts[3].trim();
    if token.is_empty() {
        return None;
    }
    let raw = format!("riot:{token}");
    let auth_header = format!("Basic {}", BASE64.encode(raw.as_bytes()));
    Some(LcuAuth {
        port,
        token: token.to_string(),
        auth_header,
    })
}

impl crate::social::ClientApi for LcuManager {
    async fn get(&self, path: &str) -> Result<crate::social::Reply, crate::social::CallError> {
        self.social_call(reqwest::Method::GET, path, None).await
    }

    async fn post(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<crate::social::Reply, crate::social::CallError> {
        self.social_call(reqwest::Method::POST, path, Some(body)).await
    }
}

/// `HTTP 204, 回應：(空)`; long bodies are cut so one reply stays one log line.
fn format_http_reply(status: u16, body: &str) -> String {
    const MAX_CHARS: usize = 300;
    let body = body.trim();
    let shown = if body.is_empty() {
        "(空)".to_string()
    } else if body.chars().count() > MAX_CHARS {
        format!("{}…", body.chars().take(MAX_CHARS).collect::<String>())
    } else {
        body.to_string()
    };
    format!("HTTP {}，回應：{}", status, shown)
}

/// Only broadcast the URIs the app handles, so noisy LCU telemetry/presence
/// events never lag the channel or flood IPC. The summoner URI catches account
/// switches while the LCU connection stays up (no reconnect, no status event);
/// the lobby URI lets the auto start-queue notice the party coming back.
fn is_forwarded_event_uri(uri: &str) -> bool {
    uri == RECEIVED_INVITATIONS_URI
        || matches!(
            uri,
            "/lol-gameflow/v1/gameflow-phase"
                | "/lol-matchmaking/v1/ready-check"
                | "/lol-champ-select/v1/session"
                | "/lol-summoner/v1/current-summoner"
                | "/lol-lobby/v2/lobby"
                | UX_STATE_REQUEST_URI
        )
}

/// The client asks itself to show or hide its window (`{"state": "ShowMain"}` …).
pub const UX_STATE_REQUEST_URI: &str = "/riotclient/ux-state/request";

fn is_league_client_process(name: &str) -> bool {
    name.eq_ignore_ascii_case("LeagueClient.exe") || name.eq_ignore_ascii_case("LeagueClientUx.exe")
}

/// Refresh the process list by name only, then load the command line and exe
/// path of the processes whose name matches. Returns the matching PIDs.
fn scan_processes_named(sys: &mut System, matches: impl Fn(&str) -> bool) -> Vec<sysinfo::Pid> {
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    let pids: Vec<sysinfo::Pid> = sys
        .processes()
        .iter()
        .filter(|(_, p)| matches(&p.name().to_string_lossy()))
        .map(|(pid, _)| *pid)
        .collect();
    if !pids.is_empty() {
        // Always re-read: a reused PID must not keep the previous command line.
        let detail = ProcessRefreshKind::nothing()
            .with_cmd(sysinfo::UpdateKind::Always)
            .with_exe(sysinfo::UpdateKind::Always);
        sys.refresh_processes_specifics(ProcessesToUpdate::Some(&pids), false, detail);
    }
    pids
}

/// A manager connected to a local stand-in for the client: each path in
/// `routes` answers 200 with its body, everything else 404.
#[cfg(test)]
pub(crate) async fn mock_client(routes: Vec<(&str, Vec<u8>)>) -> LcuManager {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let routes: std::collections::HashMap<String, Vec<u8>> =
        routes.into_iter().map(|(path, body)| (path.to_string(), body)).collect();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                match stream.read(&mut chunk).await {
                    Ok(n) if n > 0 => request.extend_from_slice(&chunk[..n]),
                    _ => break,
                }
            }
            let head = String::from_utf8_lossy(&request).into_owned();
            let path = head.split_whitespace().nth(1).unwrap_or("");
            let (status, body) = match routes.get(path) {
                Some(body) => ("200 OK", body.as_slice()),
                None => ("404 Not Found", b"{}".as_slice()),
            };
            let reply = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.write_all(body).await;
            let _ = stream.shutdown().await;
        }
    });
    let manager = LcuManager::new();
    *manager.auth.write().await = Some(LcuAuth {
        port,
        token: "tok".to_string(),
        auth_header: "Basic dGVzdA==".to_string(),
    });
    manager
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_queue_is_ranked_reads_session_then_lobby() {
        let ranked = serde_json::json!({ "gameData": { "queue": { "id": 420, "isRanked": true } } });
        let normal = serde_json::json!({ "gameData": { "queue": { "id": 480, "isRanked": false } } });
        let lobby = serde_json::json!({ "gameConfig": { "queueId": 440, "isRanked": true } });
        assert!(queue_is_ranked(Some(&ranked), None));
        assert!(!queue_is_ranked(Some(&normal), None));
        assert!(queue_is_ranked(None, Some(&lobby)));
        assert!(!queue_is_ranked(None, None));
        assert!(is_forwarded_event_uri(UX_STATE_REQUEST_URI));
    }

    #[test]
    fn test_invitation_acceptance_treats_only_404_as_unavailable() {
        use reqwest::StatusCode;

        assert_eq!(
            invitation_acceptance(StatusCode::NO_CONTENT),
            Ok(InvitationAcceptance::Accepted),
        );
        assert_eq!(
            invitation_acceptance(StatusCode::NOT_FOUND),
            Ok(InvitationAcceptance::NoLongerAvailable),
        );
        for status in [StatusCode::FORBIDDEN, StatusCode::INTERNAL_SERVER_ERROR] {
            assert_eq!(invitation_acceptance(status), Err(format!("HTTP error {status}")));
        }
    }

    #[tokio::test]
    async fn test_invitation_acceptance_preserves_connection_errors() {
        let manager = LcuManager::new();
        assert_eq!(manager.accept_invitation("invite-1").await, Err(NOT_CONNECTED.to_string()));
    }

    #[test]
    fn test_format_http_reply_marks_empty_and_cuts_long_bodies() {
        assert_eq!(format_http_reply(204, ""), "HTTP 204，回應：(空)");
        assert_eq!(format_http_reply(500, " {\"x\":1} "), "HTTP 500，回應：{\"x\":1}");
        let long = "字".repeat(400);
        assert!(format_http_reply(200, &long).ends_with('…'));
        assert_eq!(format_http_reply(200, &long).chars().count(), "HTTP 200，回應：".chars().count() + 301);
    }

    #[test]
    fn test_lobby_events_reach_the_auto_start_queue() {
        // Without this the party coming back after a game never re-ran the
        // auto start-queue check (2026-11-18 games).
        assert!(is_forwarded_event_uri("/lol-lobby/v2/lobby"));
        assert!(is_forwarded_event_uri("/lol-champ-select/v1/session"));
        assert!(is_forwarded_event_uri(RECEIVED_INVITATIONS_URI));
        assert!(is_forwarded_event_uri("/lol-lobby/v2/received-invitations"));
        assert!(!is_forwarded_event_uri("/lol-chat/v1/conversations"));
    }

    #[test]
    fn test_scan_loads_cmd_and_exe_only_for_matching_processes() {
        let me = sysinfo::get_current_pid().unwrap();
        let exe = std::env::current_exe().unwrap();
        let my_name = exe.file_name().unwrap().to_string_lossy().to_string();
        let mut sys = System::new();

        // Scanning twice covers the reused `System` the watcher keeps.
        for _ in 0..2 {
            let pids = scan_processes_named(&mut sys, |name| name.eq_ignore_ascii_case(&my_name));
            assert!(pids.contains(&me), "the test process is found by name");
            let process = sys.process(me).unwrap();
            assert!(!process.cmd().is_empty(), "command line is loaded");
            assert!(process.exe().is_some(), "exe path is loaded");
        }
        let others_with_cmd = sys
            .processes()
            .iter()
            .filter(|(pid, p)| **pid != me && !p.name().to_string_lossy().eq_ignore_ascii_case(&my_name))
            .filter(|(_, p)| !p.cmd().is_empty())
            .count();
        assert_eq!(others_with_cmd, 0, "other processes are not opened for details");
    }

    #[test]
    fn test_scan_returns_nothing_when_no_process_matches() {
        let mut sys = System::new();
        assert!(scan_processes_named(&mut sys, |_| false).is_empty());
    }

    #[test]
    fn test_league_client_process_names() {
        assert!(is_league_client_process("LeagueClientUx.exe"));
        assert!(is_league_client_process("leagueclient.exe"));
        assert!(!is_league_client_process("League of Legends.exe"));
    }

    #[test]
    fn test_trade_still_pending_ignores_idle_slots() {
        let s = |state: &str| serde_json::json!({"trades": [{"id": 4, "state": state}]});
        assert!(trade_still_pending(&s("RECEIVED"), 4));
        assert!(trade_still_pending(&s("SENT"), 4));
        assert!(!trade_still_pending(&s("AVAILABLE"), 4), "a finished trade returns to AVAILABLE");
        assert!(!trade_still_pending(&s("INVALID"), 4));
        assert!(!trade_still_pending(&s("RECEIVED"), 5));
    }

    #[test]
    fn test_lobby_is_custom_only_for_custom_lobbies() {
        let custom = serde_json::json!({"gameConfig": {"isCustom": true, "queueId": 3270}});
        let normal = serde_json::json!({"gameConfig": {"isCustom": false, "queueId": 450}});
        assert!(lobby_is_custom(&custom));
        assert!(!lobby_is_custom(&normal));
        assert!(!lobby_is_custom(&serde_json::json!({})));
    }

    #[test]
    fn test_gameflow_is_custom_refuses_matchmade_games() {
        let custom = serde_json::json!({"gameData": {"isCustomGame": true}});
        let ranked = serde_json::json!({"gameData": {"isCustomGame": false, "queue": {"id": 450}}});
        assert!(gameflow_is_custom(&custom));
        assert!(!gameflow_is_custom(&ranked));
        assert!(!gameflow_is_custom(&serde_json::json!({"phase": "None"})));
    }
    use serde_json::json;

    #[test]
    fn test_standard_champion_is_valid() {
        let item = json!({
            "id": 103,
            "name": "阿璃",
            "alias": "Ahri",
            "roles": ["mage", "assassin"]
        });
        assert!(is_valid_standard_champion(&item));
    }

    #[test]
    fn test_dummy_champion_is_rejected() {
        let item = json!({
            "id": -1,
            "name": "-1",
            "alias": "None",
            "roles": []
        });
        assert!(!is_valid_standard_champion(&item));
    }

    #[test]
    fn test_classic_mode_champion_is_rejected() {
        let item = json!({
            "id": 60001,
            "name": "Jade_Annie",
            "alias": "Jade_Annie",
            "roles": ["mage"]
        });
        assert!(!is_valid_standard_champion(&item));

        // A normal id with a Jade_/TFT alias must be rejected as well.
        let jade_alias = json!({
            "id": 900,
            "name": "安妮",
            "alias": "Jade_Annie",
            "roles": ["mage"]
        });
        assert!(!is_valid_standard_champion(&jade_alias));

        let tft_alias = json!({
            "id": 901,
            "name": "測試單位",
            "alias": "TFT_Unit",
            "roles": ["mage"]
        });
        assert!(!is_valid_standard_champion(&tft_alias));
    }

    #[test]
    fn test_parse_mastery_items_filters_and_sorts_descending() {
        let raw = json!([
            { "championId": 81, "championLevel": 5, "championPoints": 45000, "lastPlayTime": 100 },
            { "championId": 60001, "championLevel": 9, "championPoints": 999999, "lastPlayTime": 200 },
            { "championId": 103, "championLevel": 10, "championPoints": 180000, "lastPlayTime": 300 },
            { "championId": -1, "championLevel": 1, "championPoints": 500, "lastPlayTime": 50 }
        ]);
        let parsed = parse_mastery_items(&raw);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].champion_id, 103);
        assert_eq!(parsed[0].champion_points, 180000);
        assert_eq!(parsed[1].champion_id, 81);
    }

    #[test]
    fn test_parse_subset_champion_list_handles_ints_and_objects() {
        let raw_ints = json!([103, 81, 267, 103, -1, 60001]);
        assert_eq!(parse_subset_champion_list(&raw_ints), vec![103, 81, 267]);

        let raw_objs = json!([{ "championId": 99 }, { "id": 115 }]);
        assert_eq!(parse_subset_champion_list(&raw_objs), vec![99, 115]);
    }

    #[test]
    fn test_parse_account_identity_prefers_game_name_and_tag() {
        let raw = json!({
            "puuid": "summoner-puuid",
            "gameName": "測試玩家",
            "tagLine": "TW1"
        });
        let info = parse_account_identity(&raw).expect("Should parse");
        assert_eq!(info.puuid, "summoner-puuid");
        assert_eq!(info.display_name, "測試玩家#TW1");
    }

    #[test]
    fn test_parse_account_identity_falls_back_to_display_name_and_rejects_missing_puuid() {
        let legacy = json!({ "puuid": "p", "displayName": "舊名" });
        assert_eq!(
            parse_account_identity(&legacy).expect("Should parse").display_name,
            "舊名"
        );
        let no_puuid = json!({ "gameName": "無名", "tagLine": "X" });
        assert!(parse_account_identity(&no_puuid).is_none());
        let empty_puuid = json!({ "puuid": "", "gameName": "無名" });
        assert!(parse_account_identity(&empty_puuid).is_none());
    }

    #[test]
    fn test_extract_allied_identifiers_excludes_self_and_includes_party_and_friends() {
        let lobby = json!({
            "localMember": { "puuid": "me-puuid", "summonerId": 1001 },
            "members": [
                { "puuid": "me-puuid", "summonerId": 1001 },
                { "puuid": "premade-puuid", "summonerId": 1002 }
            ]
        });
        let friends = json!([
            { "puuid": "friend-puuid", "summonerId": 2001 }
        ]);

        let (puuids, sids) = extract_allied_identifiers(Some(&lobby), Some(&friends));
        assert!(!puuids.contains("me-puuid"));
        assert!(!sids.contains(&1001));
        assert!(puuids.contains("premade-puuid"));
        assert!(sids.contains(&1002));
        assert!(puuids.contains("friend-puuid"));
        assert!(sids.contains(&2001));
    }

    #[test]
    fn test_resolve_queue_id_distinguishes_practice_tool_and_sr_from_aram_mayhem() {
        // Practice tool on Summoner's Rift (queueId -1, map 11, PRACTICETOOL) -> -1 (not None!)
        let practice_session = json!({
            "gameData": { "queue": { "id": -1, "gameMode": "PRACTICETOOL" } },
            "map": { "id": 11, "gameMode": "PRACTICETOOL" }
        });
        assert_eq!(
            resolve_queue_id_from_session_or_lobby(Some(&practice_session), None),
            Some(-1)
        );

        // Summoner's Rift Solo/Duo Ranked (420)
        let sr_ranked = json!({
            "gameData": { "queue": { "id": 420, "gameMode": "CLASSIC" } },
            "map": { "id": 11, "gameMode": "CLASSIC" }
        });
        assert_eq!(
            resolve_queue_id_from_session_or_lobby(Some(&sr_ranked), None),
            Some(420)
        );

        // Custom Mayhem lobby where queueId is -1 but gameMode is KIWI -> 3270
        let custom_mayhem_lobby = json!({
            "gameConfig": { "queueId": -1, "gameMode": "KIWI", "mapId": 12 }
        });
        assert_eq!(
            resolve_queue_id_from_session_or_lobby(None, Some(&custom_mayhem_lobby)),
            Some(3270)
        );

        // Custom Howling Abyss ARAM lobby where queueId is -1 -> 3200
        let custom_aram_lobby = json!({
            "gameConfig": { "queueId": -1, "gameMode": "ARAM", "mapId": 12 }
        });
        assert_eq!(
            resolve_queue_id_from_session_or_lobby(None, Some(&custom_aram_lobby)),
            Some(3200)
        );
    }

    #[test]
    fn test_parse_lockfile_requires_alive_league_pid() {
        let content = "LeagueClient:17224:59104:secret-token-123:https";
        // Stale lockfile after reboot when League is not running (even if another app reused PID 17224).
        assert!(parse_lockfile_for_pids(content, &[]).is_none());
        assert!(parse_lockfile_for_pids(content, &[9999]).is_none());

        // Matching League PID succeeds.
        let auth = parse_lockfile_for_pids(content, &[17224, 12292]).expect("valid lockfile");
        assert_eq!(auth.port, 59104);
        assert_eq!(auth.token, "secret-token-123");
        assert!(auth.auth_header.starts_with("Basic "));

        // Malformed / empty-token lockfiles are ignored.
        assert!(parse_lockfile_for_pids("LeagueClient:17224:59104::https", &[17224]).is_none());
        assert!(parse_lockfile_for_pids("incomplete:17224", &[17224]).is_none());
    }

    #[tokio::test]
    async fn test_websocket_connect_timeout_ends_task_for_retry() {
        // Accept TCP without completing TLS (simulating a stalled client startup socket).
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accept_task = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let manager = LcuManager::new();
        let mut notices = manager.subscribe_notices();
        let auth = LcuAuth {
            port,
            token: "tok".to_string(),
            auth_header: "Basic cmlvdDp0b2s=".to_string(),
        };
        manager
            .run_websocket_with_timeouts(auth, Duration::from_millis(80), Duration::from_millis(80))
            .await;

        let notice = notices.try_recv().unwrap();
        assert_eq!(notice.title, "LCU 事件連線尚未建立");
        assert!(notice.reason.contains("逾時"));
        accept_task.abort();
    }

    #[tokio::test]
    async fn test_websocket_status_distinguishes_retries_and_replaces_stale_socket() {
        let manager = LcuManager::new();
        let mut statuses = manager.subscribe_status();
        let mut notices = manager.subscribe_notices();
        let mut websocket = None;
        let mut auth = LcuAuth {
            port: 5000,
            token: "first".to_string(),
            auth_header: String::new(),
        };
        manager.update_client_auth(Some(&auth), &mut websocket).await;
        assert!(!statuses.try_recv().unwrap().resync);
        assert_eq!(notices.try_recv().unwrap().title, "LCU 已成功連線");

        manager.ws_ended("連線被拒");
        assert_eq!(notices.try_recv().unwrap().title, "LCU 事件連線尚未建立");
        manager.ws_subscribed(auth.port);
        assert!(statuses.try_recv().unwrap().resync);
        assert_eq!(notices.try_recv().unwrap().title, "LCU 事件首次訂閱成功");
        assert_eq!(manager.health_snapshot().reconnects, 0);

        manager.ws_ended("連線被重設");
        assert_eq!(notices.try_recv().unwrap().title, "LCU 事件連線中斷");
        manager.ws_subscribed(auth.port);
        assert!(statuses.try_recv().unwrap().resync);
        assert_eq!(notices.try_recv().unwrap().title, "LCU 事件連線已恢復");
        assert_eq!(manager.health_snapshot().reconnects, 1);

        let old_socket = tokio::spawn(std::future::pending::<()>());
        let abort_handle = old_socket.abort_handle();
        websocket = Some(old_socket);
        manager.update_client_auth(Some(&auth), &mut websocket).await;
        assert!(websocket.is_some());
        auth.token = "second".to_string();
        manager.update_client_auth(Some(&auth), &mut websocket).await;
        assert!(websocket.is_none());
        assert!(abort_handle.is_finished());
        assert!(!statuses.try_recv().unwrap().resync);
        assert!(notices.try_recv().unwrap().reason.contains("認證已更新"));
        manager.ws_subscribed(auth.port);
        assert_eq!(notices.try_recv().unwrap().title, "LCU 事件已訂閱");
        assert!(statuses.try_recv().is_err());
    }
}
