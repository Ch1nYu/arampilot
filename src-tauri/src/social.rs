//! What the overview's player menu can do to another player: friend request,
//! party invitation, block and post-game report.
//!
//! Every write here answers one click: one player, one request, no retry. Read
//! checks come first, and when a check itself fails nothing is sent. The only
//! second request is the friend request's other body shape, after the client
//! refused the first one outright.
//!
//! Replies may name the player, so nothing in this file logs.

use serde::Serialize;
use serde_json::{Value, json};

/// The categories the client offers for a finished game (`trans-report-modal.json`,
/// 2027-01-01), and how many it lets the player pick.
pub const REPORT_CATEGORIES: [&str; 8] = [
    "LEAVING_AFK",
    "ASSISTING_ENEMY_TEAM",
    "THIRD_PARTY_TOOLS",
    "RANK_MANIPULATION",
    "BOTTING",
    "VERBAL_ABUSE",
    "COMMS_ABUSE_VOICE",
    "INAPPROPRIATE_NAME",
];
const MAX_REPORT_CATEGORIES: usize = 3;
const MAX_COMMENT_CHARS: usize = 1000;
const MAX_MESSAGE_CHARS: usize = 200;

const FRIEND_REQUESTS: &str = "/lol-chat/v2/friend-requests";
const ALIASES: &str = "/lol-summoner/v1/summoners/aliases";
const LOBBY: &str = "/lol-lobby/v2/lobby";
const LOBBY_INVITATIONS: &str = "/lol-lobby/v2/lobby/invitations";
const BLOCKED_PLAYERS: &str = "/lol-chat/v1/blocked-players";
const MATCH_REPORTS: &str = "/lol-player-report-sender/v1/match-history-reports";

/// Status and parsed body of one client reply; `Null` when the body is not JSON.
#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: Value,
}

impl Reply {
    fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// Why no reply came back.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CallError {
    NotConnected,
    /// The request may or may not have reached the client.
    NoResponse,
}

/// One request to the client; a trait so tests can count what would be sent.
#[allow(async_fn_in_trait)]
pub trait ClientApi {
    async fn get(&self, path: &str) -> Result<Reply, CallError>;
    async fn post(&self, path: &str, body: &Value) -> Result<Reply, CallError>;
}

/// Outcome of one action, as the menu shows it.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SocialResult {
    pub ok: bool,
    /// HTTP status the client answered with; 0 when no request got an answer.
    pub status: u16,
    /// The client's `errorCode`, or one of ours; empty on success.
    pub code: String,
    pub message: String,
    /// It was so before this click; nothing was sent.
    pub already_done: bool,
}

impl SocialResult {
    fn sent(status: u16, message: &str) -> Self {
        Self { ok: true, status, code: String::new(), message: message.into(), already_done: false }
    }

    pub fn already(message: &str) -> Self {
        Self { ok: true, status: 0, code: "ALREADY_DONE".into(), message: message.into(), already_done: true }
    }

    fn refused(code: &str, message: &str) -> Self {
        Self { ok: false, status: 0, code: code.into(), message: message.into(), already_done: false }
    }

    fn no_reply(error: CallError) -> Self {
        match error {
            CallError::NotConnected => Self::refused("NOT_CONNECTED", "LoL 客戶端未連線"),
            CallError::NoResponse => Self::refused("NO_RESPONSE", "客戶端沒有回應，無法確認有沒有送出"),
        }
    }

    /// The client's own status, `errorCode` and `message`, with the player's ids taken out.
    fn failed(reply: &Reply, who: &PlayerRef) -> Self {
        let text = |key: &str| reply.body.get(key).and_then(Value::as_str).unwrap_or("").trim();
        let mut message: String = text("message").to_string();
        if !who.puuid.is_empty() {
            message = message.replace(&who.puuid, "（玩家）");
        }
        if who.summoner_id > 0 {
            message = message.replace(&who.summoner_id.to_string(), "（玩家）");
        }
        if message.is_empty() {
            message = "客戶端拒絕了這個請求".into();
        } else if message.chars().count() > MAX_MESSAGE_CHARS {
            message = format!("{}…", message.chars().take(MAX_MESSAGE_CHARS).collect::<String>());
        }
        let code = match text("errorCode") {
            "" => format!("HTTP_{}", reply.status),
            code => code.to_string(),
        };
        Self { ok: false, status: reply.status, code, message, already_done: false }
    }

    /// A read check failed, so the write was never made.
    fn unchecked(reply: &Reply, who: &PlayerRef) -> Self {
        let failed = Self::failed(reply, who);
        Self { message: format!("事前檢查失敗，沒有送出：{}", failed.message), ..failed }
    }
}

/// Whoever the menu was opened on. Records from before detail version 3 may
/// carry only the name.
#[derive(serde::Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PlayerRef {
    pub puuid: String,
    pub summoner_id: i64,
    pub game_name: String,
    pub tag_line: String,
}

impl PlayerRef {
    fn has_name(&self) -> bool {
        !self.game_name.trim().is_empty() && !self.tag_line.trim().is_empty()
    }

    /// Whether a list entry is this player, by puuid or summoner id.
    fn is(&self, entry: &Value, puuid_key: &str, id_key: &str) -> bool {
        let puuid = entry.get(puuid_key).and_then(Value::as_str).unwrap_or("");
        let id = entry.get(id_key).and_then(Value::as_i64).unwrap_or(0);
        (!self.puuid.is_empty() && puuid == self.puuid) || (self.summoner_id > 0 && id == self.summoner_id)
    }
}

/// A puuid goes into request paths, so only its own alphabet is let through.
fn is_puuid(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

const BAD_PLAYER: &str = "這筆紀錄缺少玩家識別碼";

/// Reads `path`; anything but a 2xx ends the action.
async fn check(api: &impl ClientApi, path: &str, who: &PlayerRef) -> Result<Value, SocialResult> {
    let reply = api.get(path).await.map_err(|e| match e {
        CallError::NotConnected => SocialResult::no_reply(e),
        CallError::NoResponse => SocialResult::refused("NO_RESPONSE", "事前檢查沒有回應，沒有送出"),
    })?;
    if reply.is_success() { Ok(reply.body) } else { Err(SocialResult::unchecked(&reply, who)) }
}

fn entries(list: &Value) -> impl Iterator<Item = &Value> {
    list.as_array().into_iter().flatten()
}

fn finish(reply: Result<Reply, CallError>, who: &PlayerRef, done: &str) -> SocialResult {
    match reply {
        Ok(reply) if reply.is_success() => SocialResult::sent(reply.status, done),
        Ok(reply) => SocialResult::failed(&reply, who),
        Err(e) => SocialResult::no_reply(e),
    }
}

/* ---------- friend request ---------- */

pub async fn send_friend_request(api: &impl ClientApi, who: &PlayerRef) -> SocialResult {
    friend_request(api, who).await.unwrap_or_else(|stopped| stopped)
}

async fn friend_request(api: &impl ClientApi, who: &PlayerRef) -> Result<SocialResult, SocialResult> {
    let mut who = who.clone();
    if who.puuid.is_empty() && who.has_name() {
        who.puuid = lookup_puuid(api, &who).await?;
    }
    if !is_puuid(&who.puuid) {
        return Err(SocialResult::refused("BAD_PLAYER", BAD_PLAYER));
    }
    if check(api, &format!("/lol-chat/v2/friend-exists/{}", who.puuid), &who).await? == Value::Bool(true) {
        return Ok(SocialResult::already("你們已經是好友"));
    }
    let requests = check(api, FRIEND_REQUESTS, &who).await?;
    let waiting = entries(&requests).any(|r| {
        who.is(r, "puuid", "summonerId") && matches!(r.get("direction").and_then(Value::as_str), Some("out" | "both"))
    });
    if waiting {
        return Ok(SocialResult::already("好友邀請已經送過，等對方回覆"));
    }

    let body = json!({ "puuid": who.puuid, "direction": "out" });
    let mut reply = api.post(FRIEND_REQUESTS, &body).await;
    // Client versions disagree on the body. 400 and 405 mean this one was not
    // understood, so nothing was sent and the named shape gets one try.
    if matches!(&reply, Ok(r) if matches!(r.status, 400 | 405)) && who.has_name() {
        let named = json!({
            "puuid": who.puuid, "gameName": who.game_name, "tagLine": who.tag_line, "direction": "out",
        });
        reply = api.post(FRIEND_REQUESTS, &named).await;
    }
    Ok(finish(reply, &who, "已送出好友邀請"))
}

/// Riot ID to puuid; a lookup, although the client wants it as a POST.
async fn lookup_puuid(api: &impl ClientApi, who: &PlayerRef) -> Result<String, SocialResult> {
    let body = json!([{ "gameName": who.game_name, "tagLine": who.tag_line }]);
    let reply = api.post(ALIASES, &body).await.map_err(SocialResult::no_reply)?;
    if !reply.is_success() {
        return Err(SocialResult::unchecked(&reply, who));
    }
    entries(&reply.body)
        .find_map(|s| s.get("puuid").and_then(Value::as_str).filter(|p| is_puuid(p)))
        .map(str::to_owned)
        .ok_or_else(|| SocialResult::refused("PLAYER_NOT_FOUND", "找不到這個名稱的玩家，可能已經改名"))
}

/* ---------- party invitation ---------- */

/// One invitation in the shape of `LolLobbyLobbyInvitationDto`.
fn invitation_body(who: &PlayerRef) -> Value {
    let mut invitation = serde_json::Map::new();
    if !who.puuid.is_empty() {
        invitation.insert("toPuuid".into(), json!(who.puuid));
    }
    if who.summoner_id > 0 {
        invitation.insert("toSummonerId".into(), json!(who.summoner_id));
    }
    json!([invitation])
}

pub async fn invite_to_lobby(api: &impl ClientApi, who: &PlayerRef) -> SocialResult {
    lobby_invitation(api, who).await.unwrap_or_else(|stopped| stopped)
}

async fn lobby_invitation(api: &impl ClientApi, who: &PlayerRef) -> Result<SocialResult, SocialResult> {
    if who.puuid.is_empty() && who.summoner_id <= 0 {
        return Err(SocialResult::refused("BAD_PLAYER", BAD_PLAYER));
    }
    // Without a party the invitation routes answer a bare RPC_ERROR.
    let lobby = match api.get(LOBBY).await {
        Ok(reply) if reply.is_success() && reply.body.is_object() => reply.body,
        Ok(reply) if reply.is_success() || reply.status == 404 => {
            return Err(SocialResult::refused("NO_LOBBY", "你不在組隊房內，先開一個房間再邀請"));
        }
        Ok(reply) => return Err(SocialResult::unchecked(&reply, who)),
        Err(e) => return Err(SocialResult::no_reply(e)),
    };
    if lobby.get("members").is_some_and(|m| entries(m).any(|m| who.is(m, "puuid", "summonerId"))) {
        return Ok(SocialResult::already("對方已經在你的組隊房內"));
    }
    let invitations = check(api, LOBBY_INVITATIONS, who).await?;
    let waiting = entries(&invitations).any(|i| {
        who.is(i, "toPuuid", "toSummonerId")
            && matches!(i.get("state").and_then(Value::as_str), Some("Pending" | "Requested"))
    });
    if waiting {
        return Ok(SocialResult::already("已經邀請過，等對方回覆"));
    }
    let reply = api.post(LOBBY_INVITATIONS, &invitation_body(who)).await;
    // The reply repeats the invitation with its state: a 2xx can still carry an error.
    if let Ok(r) = &reply
        && r.is_success()
        && entries(&r.body).any(|i| i.get("state").and_then(Value::as_str) == Some("Error"))
    {
        return Ok(SocialResult {
            ok: false,
            status: r.status,
            code: "INVITATION_ERROR".into(),
            message: "客戶端收到邀請，但回報送不出去".into(),
            already_done: false,
        });
    }
    Ok(finish(reply, who, "已邀請進組隊房"))
}

/* ---------- block ---------- */

pub async fn block_player(api: &impl ClientApi, who: &PlayerRef) -> SocialResult {
    block(api, who).await.unwrap_or_else(|stopped| stopped)
}

async fn block(api: &impl ClientApi, who: &PlayerRef) -> Result<SocialResult, SocialResult> {
    let body = if !who.puuid.is_empty() {
        json!({ "puuid": who.puuid })
    } else if who.summoner_id > 0 {
        json!({ "summonerId": who.summoner_id })
    } else {
        return Err(SocialResult::refused("BAD_PLAYER", BAD_PLAYER));
    };
    let blocked = check(api, BLOCKED_PLAYERS, who).await?;
    if entries(&blocked).any(|b| who.is(b, "puuid", "summonerId")) {
        return Ok(SocialResult::already("這位玩家已經在封鎖名單"));
    }
    Ok(finish(api.post(BLOCKED_PLAYERS, &body).await, who, "已封鎖這位玩家"))
}

/* ---------- report ---------- */

/// `LolPlayerReportSenderPlayerReport`, all five fields of it.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct PlayerReport {
    offender_puuid: String,
    /// Required by the schema; match history does not provide a value.
    obfuscated_offender_puuid: String,
    categories: Vec<String>,
    game_id: u64,
    comment: String,
}

fn build_report(game_id: i64, offender_puuid: &str, categories: &[String], comment: &str) -> Result<PlayerReport, SocialResult> {
    let bad = |message: &str| SocialResult::refused("INVALID_REPORT", message);
    let game_id = u64::try_from(game_id).ok().filter(|id| *id > 0).ok_or_else(|| bad("這筆紀錄沒有對戰編號"))?;
    if !is_puuid(offender_puuid) {
        return Err(bad(BAD_PLAYER));
    }
    if categories.is_empty() || categories.len() > MAX_REPORT_CATEGORIES {
        return Err(bad("請選 1 到 3 個檢舉原因"));
    }
    let known = |c: &String| REPORT_CATEGORIES.contains(&c.as_str());
    let repeated = categories.iter().enumerate().any(|(i, c)| categories[..i].contains(c));
    if repeated || !categories.iter().all(known) {
        return Err(bad("檢舉原因不在客戶端提供的選項內"));
    }
    let comment = comment.trim();
    if comment.chars().count() > MAX_COMMENT_CHARS {
        return Err(bad("補充說明不可超過 1000 字"));
    }
    Ok(PlayerReport {
        offender_puuid: offender_puuid.to_owned(),
        obfuscated_offender_puuid: String::new(),
        categories: categories.to_vec(),
        game_id,
        comment: comment.to_owned(),
    })
}

/// Ids of the players this account already reported in one game.
pub async fn reported_players(api: &impl ClientApi, game_id: i64) -> Result<Vec<String>, SocialResult> {
    if game_id <= 0 {
        return Err(SocialResult::refused("INVALID_REPORT", "這筆紀錄沒有對戰編號"));
    }
    let path = format!("/lol-player-report-sender/v1/reported-players/gameId/{game_id}");
    let list = check(api, &path, &PlayerRef::default()).await?;
    Ok(entries(&list).filter_map(Value::as_str).map(str::to_owned).collect())
}

pub async fn report_match_player(
    api: &impl ClientApi,
    game_id: i64,
    offender_puuid: &str,
    categories: &[String],
    comment: &str,
) -> SocialResult {
    let report = match build_report(game_id, offender_puuid, categories, comment) {
        Ok(report) => report,
        Err(refused) => return refused,
    };
    match reported_players(api, game_id).await {
        Ok(reported) if reported.iter().any(|p| p == offender_puuid) => {
            return SocialResult::already("本場已檢舉過此玩家");
        }
        Ok(_) => {}
        Err(stopped) => return stopped,
    }
    let who = PlayerRef { puuid: offender_puuid.to_owned(), ..Default::default() };
    finish(api.post(MATCH_REPORTS, &json!(report)).await, &who, "已送出檢舉")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Answers from a script and keeps every request. Nothing leaves the process.
    #[derive(Default)]
    struct FakeClient {
        gets: Vec<(&'static str, Result<Reply, CallError>)>,
        posts: RefCell<Vec<Result<Reply, CallError>>>,
        sent: RefCell<Vec<(String, Value)>>,
    }

    fn reply(status: u16, body: Value) -> Result<Reply, CallError> {
        Ok(Reply { status, body })
    }

    impl FakeClient {
        fn new(gets: Vec<(&'static str, Result<Reply, CallError>)>, posts: Vec<Result<Reply, CallError>>) -> Self {
            Self { gets, posts: RefCell::new(posts), sent: RefCell::default() }
        }
        fn sent(&self) -> Vec<(String, Value)> {
            self.sent.borrow().clone()
        }
    }

    impl ClientApi for FakeClient {
        async fn get(&self, path: &str) -> Result<Reply, CallError> {
            let hit = self.gets.iter().find(|(p, _)| *p == path);
            hit.unwrap_or_else(|| panic!("unexpected GET {path}")).1.clone()
        }
        async fn post(&self, path: &str, body: &Value) -> Result<Reply, CallError> {
            self.sent.borrow_mut().push((path.to_owned(), body.clone()));
            assert!(!self.posts.borrow().is_empty(), "unexpected POST {path}");
            self.posts.borrow_mut().remove(0)
        }
    }

    fn lux() -> PlayerRef {
        PlayerRef { puuid: "p-1".into(), summoner_id: 1234567890, game_name: "隊友".into(), tag_line: "TW2".into() }
    }

    const EXISTS: &str = "/lol-chat/v2/friend-exists/p-1";
    const REPORTED: &str = "/lol-player-report-sender/v1/reported-players/gameId/77";

    fn strangers(requests: Value) -> Vec<(&'static str, Result<Reply, CallError>)> {
        vec![(EXISTS, reply(200, json!(false))), (FRIEND_REQUESTS, reply(200, requests))]
    }

    #[tokio::test]
    async fn friend_request_sends_puuid_and_direction_once() {
        let api = FakeClient::new(strangers(json!([])), vec![reply(204, Value::Null)]);
        let result = send_friend_request(&api, &lux()).await;
        assert_eq!((result.ok, result.status, result.already_done), (true, 204, false));
        assert_eq!(api.sent(), vec![(FRIEND_REQUESTS.to_string(), json!({"puuid": "p-1", "direction": "out"}))]);
    }

    #[tokio::test]
    async fn friend_request_is_not_sent_to_friends_or_twice() {
        let friends = FakeClient::new(vec![(EXISTS, reply(200, json!(true)))], vec![]);
        assert!(send_friend_request(&friends, &lux()).await.already_done);
        for direction in ["out", "both"] {
            let api = FakeClient::new(strangers(json!([{"puuid": "p-1", "direction": direction}])), vec![]);
            assert!(send_friend_request(&api, &lux()).await.already_done, "{direction}");
        }
        // Someone else's request, or one from them, is not ours.
        let others = json!([{"puuid": "p-2", "direction": "out"}, {"puuid": "p-1", "direction": "in"}]);
        let api = FakeClient::new(strangers(others), vec![reply(200, Value::Null)]);
        assert!(!send_friend_request(&api, &lux()).await.already_done);
    }

    #[tokio::test]
    async fn friend_request_tries_the_named_body_once_after_400_or_405_only() {
        for status in [400, 405] {
            let wrong = || reply(status, json!({"errorCode": "WRONG_METHOD", "message": "no"}));
            let api = FakeClient::new(strangers(json!([])), vec![wrong(), wrong()]);
            let result = send_friend_request(&api, &lux()).await;
            assert_eq!((result.ok, result.status, result.code.as_str(), result.message.as_str()), (false, status, "WRONG_METHOD", "no"));
            let sent = api.sent();
            assert_eq!(sent.len(), 2);
            assert_eq!(sent[1].1, json!({"puuid": "p-1", "gameName": "隊友", "tagLine": "TW2", "direction": "out"}));
        }
        let nameless = PlayerRef { game_name: String::new(), ..lux() };
        let api = FakeClient::new(strangers(json!([])), vec![reply(400, Value::Null)]);
        assert_eq!(send_friend_request(&api, &nameless).await.code, "HTTP_400");
        for answer in [reply(500, Value::Null), reply(409, Value::Null), Err(CallError::NoResponse)] {
            let api = FakeClient::new(strangers(json!([])), vec![answer]);
            assert!(!send_friend_request(&api, &lux()).await.ok);
            assert_eq!(api.sent().len(), 1);
        }
    }

    #[tokio::test]
    async fn friend_request_looks_the_puuid_up_by_name_when_missing() {
        let old = PlayerRef { puuid: String::new(), summoner_id: 0, ..lux() };
        let api = FakeClient::new(strangers(json!([])), vec![reply(200, json!([{"puuid": "p-1"}])), reply(200, Value::Null)]);
        assert!(send_friend_request(&api, &old).await.ok);
        let sent = api.sent();
        assert_eq!(sent[0], (ALIASES.to_string(), json!([{"gameName": "隊友", "tagLine": "TW2"}])));
        assert_eq!(sent[1].1["puuid"], "p-1");

        let renamed = FakeClient::new(vec![], vec![reply(200, json!([]))]);
        assert_eq!(send_friend_request(&renamed, &old).await.code, "PLAYER_NOT_FOUND");
        let nobody = FakeClient::default();
        assert_eq!(send_friend_request(&nobody, &PlayerRef::default()).await.code, "BAD_PLAYER");
        let hostile = PlayerRef { puuid: "../x?y".into(), ..Default::default() };
        assert_eq!(send_friend_request(&nobody, &hostile).await.code, "BAD_PLAYER");
    }

    #[tokio::test]
    async fn a_failed_check_sends_nothing() {
        let down = || reply(503, json!({"errorCode": "CHAT_DOWN", "message": "not ready"}));
        let api = FakeClient::new(vec![(EXISTS, down()), (BLOCKED_PLAYERS, down()), (REPORTED, down()), (LOBBY, down())], vec![]);
        let report = report_match_player(&api, 77, "p-1", &["BOTTING".into()], "").await;
        for result in [send_friend_request(&api, &lux()).await, block_player(&api, &lux()).await, invite_to_lobby(&api, &lux()).await, report] {
            assert_eq!((result.ok, result.status, result.code.as_str()), (false, 503, "CHAT_DOWN"));
            assert!(result.message.contains("沒有送出"));
        }
        let gone = FakeClient::new(vec![(BLOCKED_PLAYERS, Err(CallError::NotConnected))], vec![]);
        assert_eq!(block_player(&gone, &lux()).await.code, "NOT_CONNECTED");
        assert!(api.sent().is_empty() && gone.sent().is_empty());
    }

    fn party(members: Value, invitations: Value) -> Vec<(&'static str, Result<Reply, CallError>)> {
        vec![(LOBBY, reply(200, json!({"members": members}))), (LOBBY_INVITATIONS, reply(200, invitations))]
    }

    #[tokio::test]
    async fn invitation_needs_a_party_and_carries_both_ids() {
        let api = FakeClient::new(vec![(LOBBY, reply(404, json!({"errorCode": "RPC_ERROR"})))], vec![]);
        let result = invite_to_lobby(&api, &lux()).await;
        assert_eq!((result.ok, result.code.as_str()), (false, "NO_LOBBY"));

        let api = FakeClient::new(party(json!([{"puuid": "me"}]), json!([])), vec![reply(200, json!([{"state": "Pending"}]))]);
        assert!(invite_to_lobby(&api, &lux()).await.ok);
        assert_eq!(api.sent(), vec![(LOBBY_INVITATIONS.to_string(), json!([{"toPuuid": "p-1", "toSummonerId": 1234567890i64}]))]);
        assert_eq!(invitation_body(&PlayerRef { summoner_id: 0, ..lux() }), json!([{"toPuuid": "p-1"}]));
    }

    #[tokio::test]
    async fn invitation_is_not_repeated_and_a_declined_one_may_be() {
        for state in ["Pending", "Requested"] {
            let api = FakeClient::new(party(json!([]), json!([{"toSummonerId": 1234567890i64, "state": state}])), vec![]);
            assert!(invite_to_lobby(&api, &lux()).await.already_done, "{state}");
        }
        let inside = FakeClient::new(party(json!([{"puuid": "p-1"}]), json!([])), vec![]);
        assert!(invite_to_lobby(&inside, &lux()).await.already_done);
        let declined = json!([{"toPuuid": "p-1", "state": "Declined"}]);
        let api = FakeClient::new(party(json!([]), declined), vec![reply(200, json!([{"state": "Error"}]))]);
        let result = invite_to_lobby(&api, &lux()).await;
        assert_eq!((result.ok, result.status, result.code.as_str()), (false, 200, "INVITATION_ERROR"));
    }

    #[tokio::test]
    async fn block_uses_puuid_then_summoner_id_and_checks_the_list() {
        let listed = json!([{"puuid": "p-1", "summonerId": 5}]);
        let api = FakeClient::new(vec![(BLOCKED_PLAYERS, reply(200, listed))], vec![]);
        assert!(block_player(&api, &lux()).await.already_done);
        let by_id = PlayerRef { puuid: String::new(), ..lux() };
        for (who, body) in [(lux(), json!({"puuid": "p-1"})), (by_id, json!({"summonerId": 1234567890i64}))] {
            let api = FakeClient::new(vec![(BLOCKED_PLAYERS, reply(200, json!([])))], vec![reply(200, Value::Null)]);
            assert!(block_player(&api, &who).await.ok);
            assert_eq!(api.sent(), vec![(BLOCKED_PLAYERS.to_string(), body)]);
        }
    }

    fn cats(list: &[&str]) -> Vec<String> {
        list.iter().map(|c| c.to_string()).collect()
    }

    #[test]
    fn report_accepts_one_to_three_of_the_eight_categories() {
        for category in REPORT_CATEGORIES {
            assert!(build_report(77, "p-1", &cats(&[category]), "").is_ok(), "{category}");
        }
        assert!(build_report(77, "p-1", &cats(&REPORT_CATEGORIES[..3]), &"字".repeat(1000)).is_ok());
        let bad: [(i64, &str, Vec<String>, String); 9] = [
            (0, "p-1", cats(&["BOTTING"]), String::new()),
            (-1, "p-1", cats(&["BOTTING"]), String::new()),
            (77, "", cats(&["BOTTING"]), String::new()),
            (77, "a/b", cats(&["BOTTING"]), String::new()),
            (77, "p-1", vec![], String::new()),
            (77, "p-1", cats(&REPORT_CATEGORIES[..4]), String::new()),
            (77, "p-1", cats(&["NEGATIVE_ATTITUDE"]), String::new()),
            (77, "p-1", cats(&["BOTTING", "BOTTING"]), String::new()),
            (77, "p-1", cats(&["BOTTING"]), "字".repeat(1001)),
        ];
        for (game, puuid, categories, comment) in bad {
            let refused = build_report(game, puuid, &categories, &comment).unwrap_err();
            assert_eq!(refused.code, "INVALID_REPORT", "{game} {puuid} {categories:?}");
        }
    }

    #[tokio::test]
    async fn report_body_has_exactly_the_five_fields() {
        let api = FakeClient::new(vec![(REPORTED, reply(200, json!(["p-9"])))], vec![reply(200, json!({}))]);
        let result = report_match_player(&api, 77, "p-1", &cats(&["LEAVING_AFK", "VERBAL_ABUSE"]), " 中離 ").await;
        assert_eq!((result.ok, result.status), (true, 200));
        assert_eq!(api.sent(), vec![(MATCH_REPORTS.to_string(), json!({
            "offenderPuuid": "p-1",
            "obfuscatedOffenderPuuid": "",
            "categories": ["LEAVING_AFK", "VERBAL_ABUSE"],
            "gameId": 77,
            "comment": "中離",
        }))]);
        assert!(api.sent()[0].1.get("offenderSummonerId").is_none());
    }

    #[tokio::test]
    async fn report_is_neither_repeated_nor_retried() {
        let api = FakeClient::new(vec![(REPORTED, reply(200, json!(["p-1"])))], vec![]);
        let result = report_match_player(&api, 77, "p-1", &cats(&["BOTTING"]), "").await;
        assert_eq!((result.already_done, result.message.as_str()), (true, "本場已檢舉過此玩家"));

        let refusal = json!({"errorCode": "RPC_ERROR", "httpStatus": 404, "message": "Retrieved match token from honor is empty for p-1."});
        let api = FakeClient::new(vec![(REPORTED, reply(200, json!([])))], vec![reply(404, refusal)]);
        let result = report_match_player(&api, 77, "p-1", &cats(&["BOTTING"]), "").await;
        assert_eq!((result.status, result.code.as_str()), (404, "RPC_ERROR"));
        assert_eq!(result.message, "Retrieved match token from honor is empty for （玩家）.");
        assert_eq!(api.sent().len(), 1);

        // Refused before any request, the check included.
        let untouched = FakeClient::default();
        assert_eq!(report_match_player(&untouched, 77, "p-1", &[], "").await.code, "INVALID_REPORT");
    }

    #[test]
    fn result_serializes_for_the_page() {
        assert_eq!(
            json!(SocialResult::already("x")),
            json!({"ok": true, "status": 0, "code": "ALREADY_DONE", "message": "x", "alreadyDone": true})
        );
    }
}
