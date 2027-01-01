//! Match history: one record per game, built from the execution log.
//!
//! Pure data and functions. The caller in `lib.rs` opens a record when champ
//! select starts, forwards every execution-log line of that game, and closes
//! the record when the game ends. Win/loss and the ids champ select never saw
//! are filled in afterwards from the LoL client's match-history JSON. Nothing
//! here touches Tauri, the network or globals; the JSONL helpers at the bottom
//! are driven explicitly by the caller.

use serde::{Deserialize, Serialize};
use std::io::{Read, Seek, SeekFrom, Write};

/// How many records `match-history.jsonl` keeps.
pub const KEEP_RECORDS: usize = 200;
/// How many execution-log lines one record keeps.
pub const MAX_LOG_LINES: usize = 300;

/// One `exec-log.jsonl` line, kept as-is for the per-game detail view.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct LogLine {
    #[serde(default)]
    pub date: String,
    pub time: String,
    pub kind: String,
    pub title: String,
    pub reason: String,
}

/// How the game ended, as far as the app can tell.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum MatchResult {
    Win,
    Loss,
    /// Champ select ended without the game starting (dodge, no pick).
    NotPlayed,
    /// The game started but no match history was found for it yet.
    Unknown,
}

/// One collected game.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MatchRecord {
    pub game_id: Option<i64>,
    /// Champ select start, `YYYY-MM-DD`.
    pub date: String,
    /// Champ select start, `HH:MM:SS`.
    pub time: String,
    pub queue_id: Option<i32>,
    pub champion_id: Option<i64>,
    /// The account that played it (`None` in records written before 0.5).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub puuid: Option<String>,
    pub result: MatchResult,
    pub actions: Vec<String>,
    pub log: Vec<LogLine>,
    /// Per-game detail from `GET /lol-match-history/v1/games/{gameId}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<GameDetail>,
    /// Name of the ranking save that was active when the record opened (`None`
    /// in older records, or when no save existed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ranking_save: Option<String>,
}

/// One augment of the augment lookup table, as the LCU names it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AugmentInfo {
    pub name: String,
    /// `silver`, `gold`, `prismatic` or empty when unknown.
    pub rarity: String,
}

/// One augment a player picked in a game, named from the lookup table.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AugmentPick {
    pub id: i64,
    pub name: String,
    pub rarity: String,
}

/// One participant of a game, flattened for the detail view.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlayerStats {
    pub team_id: i64,
    pub win: bool,
    pub is_me: bool,
    /// `gameName#tagLine`.
    pub name: String,
    pub champion_id: i64,
    /// `stats.champLevel`.
    pub level: i64,
    pub kills: i64,
    pub deaths: i64,
    pub assists: i64,
    /// `stats.totalDamageDealtToChampions`.
    pub damage_to_champions: i64,
    /// `stats.totalDamageTaken`.
    pub damage_taken: i64,
    /// `stats.totalHeal`.
    pub healing: i64,
    /// `stats.timeCCingOthers`, in seconds.
    #[serde(default)]
    pub cc_sec: i64,
    /// `stats.goldEarned`.
    pub gold: i64,
    /// `stats.item0..item6` in order, zeros dropped.
    pub items: Vec<i64>,
    /// `stats.playerAugment1..6` in order, zeros dropped.
    pub augments: Vec<AugmentPick>,
    /// `spell1Id`, `spell2Id`.
    pub spells: Vec<i64>,
    /// `participantIdentities[].player` ids and name parts, for the overview's
    /// player menu; empty or 0 in details saved before version 3.
    #[serde(default)]
    pub puuid: String,
    #[serde(default)]
    pub summoner_id: i64,
    #[serde(default)]
    pub game_name: String,
    #[serde(default)]
    pub tag_line: String,
}

/// Bumped when [`GameDetail`] gains fields, so records parsed before are re-fetched
/// while the client still lists the game. 2: `ccSec`.
/// 3: `puuid`, `summonerId`, `gameName`, `tagLine`.
pub const DETAIL_VERSION: u32 = 3;

/// Everything the detail view needs from one game.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GameDetail {
    /// [`DETAIL_VERSION`] when parsed; older records (0) are fetched again.
    #[serde(default)]
    pub version: u32,
    /// Top-level `gameDuration`, in seconds.
    pub duration_sec: i64,
    /// Payload order (the LCU lists team 100 first, then team 200).
    pub players: Vec<PlayerStats>,
}

/// The puuid of the account that played `game_id`, when its record has one.
pub fn record_puuid(records: &[MatchRecord], game_id: i64) -> Option<&str> {
    records
        .iter()
        .find(|r| r.game_id == Some(game_id))
        .and_then(|r| r.puuid.as_deref())
        .filter(|p| !p.is_empty())
}

/// A record from before 0.5 that has no account yet and could still get one:
/// it reached the game (dodges never count) and has a game id to look up.
pub fn needs_owner(record: &MatchRecord) -> bool {
    record.puuid.as_deref().is_none_or(str::is_empty)
        && record.game_id.is_some()
        && record.result != MatchResult::NotPlayed
}

/// Tags records that [`needs_owner`] with `puuid`, the logged-in account, when
/// that account played them: their game is in its match list `listed`, or their
/// detail's "me" is named `name`. "Me" in a legacy detail is whoever was logged
/// in when it was fetched, so another name means another account and the record
/// stays untagged. True when any record changed.
pub fn claim_records(
    records: &mut [MatchRecord],
    listed: &std::collections::HashSet<i64>,
    puuid: &str,
    name: &str,
) -> bool {
    if puuid.trim().is_empty() {
        return false;
    }
    let mut changed = false;
    for record in records.iter_mut().filter(|r| needs_owner(r)) {
        let in_list = record.game_id.is_some_and(|id| listed.contains(&id));
        let named_me = !name.is_empty()
            && record
                .detail
                .iter()
                .flat_map(|d| &d.players)
                .any(|p| p.is_me && p.name == name);
        if in_list || named_me {
            record.puuid = Some(puuid.to_string());
            changed = true;
        }
    }
    changed
}

/// `gameName#tagLine` of an identity such as `/lol-summoner/v1/current-summoner`,
/// written the way [`PlayerStats::name`] is.
pub fn identity_name(identity: &serde_json::Value) -> String {
    player_name(Some(identity))
}

/// Collects the open record of one game at a time.
#[derive(Default)]
pub struct MatchCollector {
    current: Option<MatchRecord>,
    /// `mark_game_started` was called for the open record.
    played: bool,
}

impl MatchCollector {
    pub fn new() -> Self {
        Self::default()
    }

    /// Opens a record. If one is already open, it is finished first and returned.
    pub fn start(&mut self, date: &str, time: &str, queue_id: Option<i32>) -> Option<MatchRecord> {
        let previous = self.finish();
        self.current = Some(MatchRecord {
            game_id: None,
            date: date.to_string(),
            time: time.to_string(),
            queue_id,
            champion_id: None,
            puuid: None,
            result: MatchResult::Unknown, // decided in `finish`
            actions: Vec::new(),
            log: Vec::new(),
            detail: None,
            ranking_save: None,
        });
        self.played = false;
        previous
    }

    /// The account playing the open record.
    pub fn set_puuid(&mut self, puuid: Option<String>) {
        if let Some(record) = self.current.as_mut() {
            record.puuid = puuid.filter(|p| !p.trim().is_empty());
        }
    }

    /// The ranking save active for the open record.
    pub fn set_ranking_save(&mut self, name: Option<String>) {
        if let Some(record) = self.current.as_mut() {
            record.ranking_save = name;
        }
    }

    pub fn is_open(&self) -> bool {
        self.current.is_some()
    }

    /// Appends to the open record; no-op when none is open; keeps only the
    /// first [`MAX_LOG_LINES`] lines.
    pub fn record_log(&mut self, line: LogLine) {
        if let Some(record) = self.current.as_mut()
            && record.log.len() < MAX_LOG_LINES
        {
            record.log.push(line);
        }
    }

    /// The game really started (GameStart / InProgress). Sets `game_id` when
    /// `Some`; a later `Some` overwrites, `None` keeps what is there.
    pub fn mark_game_started(&mut self, game_id: Option<i64>) {
        if let Some(record) = self.current.as_mut() {
            self.played = true;
            if game_id.is_some() {
                record.game_id = game_id;
            }
        }
    }

    /// The open record reached the game but has no game id yet (every lookup
    /// at GameStart / InProgress failed), so its result could never be filled.
    pub fn missing_game_id(&self) -> bool {
        self.played && self.current.as_ref().is_some_and(|r| r.game_id.is_none())
    }

    /// Ignores 0 and negative ids; a later valid id overwrites.
    pub fn set_champion(&mut self, champion_id: i64) {
        if champion_id <= 0 {
            return;
        }
        if let Some(record) = self.current.as_mut() {
            record.champion_id = Some(champion_id);
        }
    }

    /// The champion held in champ select, from every session event. Ignored once
    /// the game started, so the next champ select cannot rename a record that is
    /// still open.
    pub fn set_select_champion(&mut self, champion_id: i64) {
        if !self.played {
            self.set_champion(champion_id);
        }
    }

    /// The open record, while a champ select or game is being collected.
    pub fn current(&self) -> Option<&MatchRecord> {
        self.current.as_ref()
    }

    /// Closes and returns the open record: `Unknown` if `mark_game_started` was
    /// called, else `NotPlayed`; actions come from the log. `None` when nothing
    /// is open.
    pub fn finish(&mut self) -> Option<MatchRecord> {
        let mut record = self.current.take()?;
        record.result = if self.played {
            MatchResult::Unknown
        } else {
            MatchResult::NotPlayed
        };
        record.actions = action_tags(&record.log);
        self.played = false;
        Some(record)
    }
}

/// Ordered, de-duplicated short tags for what the app did in champ select.
///
/// Only `kind == "act"` lines count, matched on the exact title. Unknown titles
/// are ignored, and the output order is fixed no matter the log order.
pub fn action_tags(log: &[LogLine]) -> Vec<String> {
    const TAGS: [&str; 4] = ["搶到板凳", "換角", "選卡", "帶技能"];
    let mut seen = [false; TAGS.len()];
    for line in log.iter().filter(|line| line.kind == "act") {
        let index = match line.title.as_str() {
            "已自動換成板凳英雄" | "已從板凳秒換偏好英雄" | "已手動搶下板凳英雄" => {
                0
            }
            "已手動同意隊友換角" => 1,
            "已自動選擇開局英雄卡" | "已選擇開局英雄卡" => 2,
            "已自動帶上召喚師技能" => 3,
            _ => continue,
        };
        seen[index] = true;
    }
    TAGS.iter()
        .zip(seen)
        .filter(|(_, hit)| *hit)
        .map(|(tag, _)| (*tag).to_string())
        .collect()
}

/// Fills win/loss, `champion_id` and `queue_id` from the LCU match-history
/// payload (`GET /lol-match-history/v1/products/lol/current-summoner/matches`).
///
/// Only records that are still `Unknown`, carry a `game_id` and match a game
/// are touched; ids already known are kept. Malformed JSON changes nothing.
/// Returns true when any record changed.
pub fn apply_match_history(records: &mut [MatchRecord], games: &serde_json::Value) -> bool {
    let Some(games) = games
        .get("games")
        .and_then(|games| games.get("games"))
        .and_then(|games| games.as_array())
    else {
        return false;
    };
    let mut changed = false;
    for record in records.iter_mut() {
        if record.result != MatchResult::Unknown {
            continue;
        }
        let Some(game_id) = record.game_id else {
            continue;
        };
        let Some(game) = games
            .iter()
            .find(|game| game.get("gameId").and_then(|id| id.as_i64()) == Some(game_id))
        else {
            continue;
        };
        let participant = game
            .get("participants")
            .and_then(|participants| participants.as_array())
            .and_then(|participants| participants.first());
        let Some(win) = participant
            .and_then(|participant| participant.get("stats"))
            .and_then(|stats| stats.get("win"))
            .and_then(|win| win.as_bool())
        else {
            continue;
        };
        record.result = if win {
            MatchResult::Win
        } else {
            MatchResult::Loss
        };
        if record.champion_id.is_none() {
            record.champion_id = participant
                .and_then(|participant| participant.get("championId"))
                .and_then(|id| id.as_i64());
        }
        if record.queue_id.is_none() {
            record.queue_id = game
                .get("queueId")
                .and_then(|id| id.as_i64())
                .map(|id| id as i32);
        }
        changed = true;
    }
    changed
}

/// Whether `game_id` has dropped out of the client's match list for good: not
/// listed, and older than every game that is. A game that just ended is newer
/// than all of them (the list lags the end of the game), so it still counts.
pub fn left_match_list(game_id: i64, listed: &std::collections::HashSet<i64>) -> bool {
    !listed.contains(&game_id) && listed.iter().min().is_some_and(|&oldest| game_id < oldest)
}

/// What `GET /lol-match-history/v1/games/{gameId}` said about one game.
#[derive(Debug, Clone, PartialEq)]
pub enum GameLookup {
    Found(serde_json::Value),
    /// HTTP 404: the client's match history has no such game.
    NotFound,
    /// No answer, another status or an unusable body: try again another run.
    Failed(String),
}

/// Classifies the games endpoint's reply for `game_id`. Only a 404 is "not
/// found"; a 200 counts only when it is that game with its participants.
pub fn classify_game_lookup(status: u16, body: Option<serde_json::Value>, game_id: i64) -> GameLookup {
    match status {
        404 => GameLookup::NotFound,
        200..=299 => match body {
            Some(game)
                if game.get("gameId").and_then(|v| v.as_i64()) == Some(game_id)
                    && game
                        .get("participants")
                        .and_then(|v| v.as_array())
                        .is_some_and(|p| !p.is_empty()) =>
            {
                GameLookup::Found(game)
            }
            _ => GameLookup::Failed(format!("HTTP {status}，內容不是這場對戰")),
        },
        _ => GameLookup::Failed(format!("HTTP {status}")),
    }
}

/// How many games one run looks up by id outside the client's match list.
pub const MAX_DIRECT_LOOKUPS: usize = 20;

/// Games of the logged-in account (`current_puuid`, whose match list `listed`
/// is) that left that list while still missing their result or detail, newest
/// first. The client may still answer for them by id, so they are looked up
/// one by one instead of being given up on.
pub fn direct_lookup_ids(
    records: &[MatchRecord],
    listed: &std::collections::HashSet<i64>,
    current_puuid: &str,
) -> Vec<i64> {
    if current_puuid.trim().is_empty() {
        return Vec::new();
    }
    let mut ids: Vec<i64> = records
        .iter()
        .filter(|r| r.puuid.as_deref() == Some(current_puuid))
        .filter(|r| needs_detail(r) || r.result == MatchResult::Unknown)
        .filter_map(|r| r.game_id)
        .filter(|id| left_match_list(*id, listed))
        .collect();
    ids.sort_unstable_by(|a, b| b.cmp(a));
    ids.dedup();
    ids.truncate(MAX_DIRECT_LOOKUPS);
    ids
}

/// Games to stop asking for this run: still incomplete and gone from `listed`,
/// the match list of `current_puuid`. A game tagged with another account is not
/// judged by this list, so it is filled once that account logs in again.
pub fn games_to_give_up(
    records: &[MatchRecord],
    listed: &std::collections::HashSet<i64>,
    current_puuid: &str,
) -> Vec<i64> {
    records
        .iter()
        .filter(|r| needs_detail(r) || r.result == MatchResult::Unknown)
        .filter(|r| r.puuid.as_deref().is_none_or(|p| p.is_empty() || p == current_puuid))
        .filter_map(|r| r.game_id)
        .filter(|id| left_match_list(*id, listed))
        .collect()
}

/// A record that can never get a result or per-game detail, so it would show
/// "result unknown" forever: it reached the game and has neither, and either
/// has no game id to look up, or names a game of the logged-in account
/// (`current_puuid`, whose match list `listed` is) that has dropped out of that
/// list and that the client answered 404 for when asked by id (`not_found`).
/// Records of another account or with no account are never judged; dodges
/// (`NotPlayed`) are never unfillable.
pub fn is_unfillable(
    record: &MatchRecord,
    listed: &std::collections::HashSet<i64>,
    current_puuid: &str,
    not_found: &std::collections::HashSet<i64>,
) -> bool {
    if record.result != MatchResult::Unknown || record.detail.is_some() {
        return false;
    }
    match record.game_id {
        None => true,
        Some(game_id) => {
            let mine = !current_puuid.trim().is_empty()
                && record.puuid.as_deref() == Some(current_puuid);
            mine && left_match_list(game_id, listed) && not_found.contains(&game_id)
        }
    }
}

/// Removes every [`is_unfillable`] record and returns them in file order.
pub fn take_unfillable(
    records: &mut Vec<MatchRecord>,
    listed: &std::collections::HashSet<i64>,
    current_puuid: &str,
    not_found: &std::collections::HashSet<i64>,
) -> Vec<MatchRecord> {
    let (gone, kept): (Vec<_>, Vec<_>) = std::mem::take(records)
        .into_iter()
        .partition(|r| is_unfillable(r, listed, current_puuid, not_found));
    *records = kept;
    gone
}

/// Copies the match-history file to `<backups>/match-history-<stamp>-<reason>.jsonl`
/// before records are removed from it. Returns the copy's path.
pub fn backup_records_file(
    path: &std::path::Path,
    backups: &std::path::Path,
    stamp: &str,
    reason: &str,
) -> Result<std::path::PathBuf, String> {
    std::fs::create_dir_all(backups).map_err(|e| e.to_string())?;
    let copy = backups.join(format!("match-history-{stamp}-{reason}.jsonl"));
    std::fs::copy(path, &copy).map_err(|e| e.to_string())?;
    Ok(copy)
}

/// Game ids of the client's recent match-history payload, read from the same
/// JSON path as [`apply_match_history`]. Malformed payloads list no games.
pub fn listed_game_ids(list: &serde_json::Value) -> std::collections::HashSet<i64> {
    let games = list
        .get("games")
        .and_then(|games| games.get("games"))
        .and_then(|games| games.as_array());
    games
        .map(|games| {
            games
                .iter()
                .filter_map(|game| game.get("gameId").and_then(|id| id.as_i64()))
                .collect()
        })
        .unwrap_or_default()
}

/// Reads a number field, `0` when it is missing or not a number.
fn int_at(value: Option<&serde_json::Value>, key: &str) -> i64 {
    value
        .and_then(|value| value.get(key))
        .and_then(|value| value.as_i64())
        .unwrap_or(0)
}

/// The display name of an identity: `gameName#tagLine`, `gameName` when there
/// is no tag line, `summonerName` when there is no game name, else empty.
fn player_name(player: Option<&serde_json::Value>) -> String {
    let text = |key: &str| {
        player
            .and_then(|player| player.get(key))
            .and_then(|value| value.as_str())
            .unwrap_or("")
    };
    let game_name = text("gameName");
    let tag_line = text("tagLine");
    match (game_name.is_empty(), tag_line.is_empty()) {
        (false, false) => format!("{game_name}#{tag_line}"),
        (false, true) => game_name.to_string(),
        (true, _) => text("summonerName").to_string(),
    }
}

/// Parses one game of `GET /lol-match-history/v1/games/{gameId}` into the
/// per-game detail view.
///
/// `participants[]` is joined to `participantIdentities[]` on `participantId`
/// and keeps the payload order. `is_me` marks the identity whose `puuid` is
/// `my_puuid` (never when `my_puuid` is empty). Missing numbers read as `0`,
/// a missing `stats.win` as `false`. Returns `None` when `game` is not an
/// object or `participants` is missing, not an array or empty.
pub fn parse_game_detail(
    game: &serde_json::Value,
    my_puuid: &str,
    augments: &std::collections::HashMap<i64, AugmentInfo>,
) -> Option<GameDetail> {
    if !game.is_object() {
        return None;
    }
    let participants = game.get("participants")?.as_array()?;
    if participants.is_empty() {
        return None;
    }
    let identities: std::collections::HashMap<i64, &serde_json::Value> = game
        .get("participantIdentities")
        .and_then(|identities| identities.as_array())
        .map(|identities| {
            identities
                .iter()
                .filter_map(|identity| {
                    let id = identity.get("participantId")?.as_i64()?;
                    Some((id, identity.get("player")?))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut players = Vec::with_capacity(participants.len());
    for participant in participants {
        let stats = participant.get("stats");
        let player = participant
            .get("participantId")
            .and_then(|id| id.as_i64())
            .and_then(|id| identities.get(&id))
            .copied();
        let player_text = |key: &str| {
            player
                .and_then(|player| player.get(key))
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string()
        };
        let puuid = player_text("puuid");
        players.push(PlayerStats {
            team_id: int_at(Some(participant), "teamId"),
            win: stats
                .and_then(|stats| stats.get("win"))
                .and_then(|win| win.as_bool())
                .unwrap_or(false),
            is_me: !my_puuid.is_empty() && puuid == my_puuid,
            name: player_name(player),
            champion_id: int_at(Some(participant), "championId"),
            level: int_at(stats, "champLevel"),
            kills: int_at(stats, "kills"),
            deaths: int_at(stats, "deaths"),
            assists: int_at(stats, "assists"),
            damage_to_champions: int_at(stats, "totalDamageDealtToChampions"),
            damage_taken: int_at(stats, "totalDamageTaken"),
            healing: int_at(stats, "totalHeal"),
            cc_sec: int_at(stats, "timeCCingOthers"),
            gold: int_at(stats, "goldEarned"),
            items: (0..=6)
                .map(|slot| int_at(stats, &format!("item{slot}")))
                .filter(|id| *id != 0)
                .collect(),
            augments: (1..=6)
                .map(|slot| int_at(stats, &format!("playerAugment{slot}")))
                .filter(|id| *id != 0)
                .map(|id| {
                    let info = augments.get(&id);
                    AugmentPick {
                        id,
                        name: info.map(|info| info.name.clone()).unwrap_or_default(),
                        rarity: info.map(|info| info.rarity.clone()).unwrap_or_default(),
                    }
                })
                .collect(),
            spells: vec![
                int_at(Some(participant), "spell1Id"),
                int_at(Some(participant), "spell2Id"),
            ],
            puuid,
            summoner_id: int_at(player, "summonerId"),
            game_name: player_text("gameName"),
            tag_line: player_text("tagLine"),
        });
    }
    Some(GameDetail {
        version: DETAIL_VERSION,
        duration_sec: int_at(Some(game), "gameDuration"),
        players,
    })
}

/// Appends the non-zero ids of `prefix` + `slots` in `stats` to `out`, skipping
/// ids already there.
fn push_slot_ids(
    stats: &serde_json::Value,
    prefix: &str,
    slots: std::ops::RangeInclusive<usize>,
    out: &mut Vec<i64>,
) {
    for slot in slots {
        let id = int_at(Some(stats), &format!("{prefix}{slot}"));
        if id != 0 && !out.contains(&id) {
            out.push(id);
        }
    }
}

/// The non-zero augment and item ids of every participant of one game, so the
/// caller can look their names up in one go.
///
/// Both lists are de-duplicated and keep payload order. A game without
/// `participants` yields two empty lists.
pub fn picked_ids(game: &serde_json::Value) -> (Vec<i64>, Vec<i64>) {
    let mut augments = Vec::new();
    let mut items = Vec::new();
    let participants = game
        .get("participants")
        .and_then(|participants| participants.as_array());
    for stats in participants
        .into_iter()
        .flatten()
        .filter_map(|participant| participant.get("stats"))
    {
        push_slot_ids(stats, "playerAugment", 1..=6, &mut augments);
        push_slot_ids(stats, "item", 0..=6, &mut items);
    }
    (augments, items)
}

/// Stores the detail on the record and takes champion and win/loss from the
/// player that is me. A `NotPlayed` record keeps its result; without a player
/// that is me only `detail` changes.
pub fn apply_game_detail(record: &mut MatchRecord, detail: GameDetail) {
    if let Some(me) = detail.players.iter().find(|player| player.is_me) {
        record.champion_id = Some(me.champion_id);
        if record.result != MatchResult::NotPlayed {
            record.result = if me.win {
                MatchResult::Win
            } else {
                MatchResult::Loss
            };
        }
    }
    record.detail = Some(detail);
}

/// Whether the record still needs its per-game detail fetched.
pub fn needs_detail(record: &MatchRecord) -> bool {
    record.game_id.is_some()
        && record.detail.as_ref().is_none_or(|detail| detail.version < DETAIL_VERSION)
        && record.result != MatchResult::NotPlayed
}

/// Stores each detail on the record with that `game_id` that still needs one;
/// a record of another game, a `NotPlayed` one and an already detailed one are
/// left alone. Returns true when any record changed.
pub fn apply_details(records: &mut [MatchRecord], details: Vec<(i64, GameDetail)>) -> bool {
    let mut changed = false;
    for (game_id, detail) in details {
        let Some(record) = records
            .iter_mut()
            .find(|record| record.game_id == Some(game_id) && needs_detail(record))
        else {
            continue;
        };
        apply_game_detail(record, detail);
        changed = true;
    }
    changed
}

/// Missing file -> empty vec; lines that fail to parse are skipped, even when
/// they are not valid UTF-8 (a write cut off inside a character). Oldest first
/// (file order).
pub fn read_records(path: &std::path::Path) -> Vec<MatchRecord> {
    let Ok(bytes) = std::fs::read(path) else {
        return Vec::new();
    };
    bytes
        .split(|&b| b == b'\n')
        .filter_map(|line| serde_json::from_slice(line).ok())
        .collect()
}

/// Swaps in a whole new file (creating parent dirs), one JSON object per line,
/// keeping only the last `keep` records. A crash leaves the old file intact.
pub fn write_records(
    path: &std::path::Path,
    records: &[MatchRecord],
    keep: usize,
) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let kept = &records[records.len().saturating_sub(keep)..];
    let mut text = String::new();
    for record in kept {
        let line = serde_json::to_string(record).map_err(std::io::Error::other)?;
        text.push_str(&line);
        text.push('\n');
    }
    crate::config::write_atomic(path, &text).map_err(std::io::Error::other)
}

/// The record names a game that really started.
fn reached_game(record: &MatchRecord) -> bool {
    record.game_id.is_some() && record.result != MatchResult::NotPlayed
}

/// Folds `later`, another record of the same game, into `record`. What `record`
/// already knows stays: it saw champ select, and may have its result by now.
fn merge_same_game(record: &mut MatchRecord, later: &MatchRecord) {
    let room = MAX_LOG_LINES.saturating_sub(record.log.len());
    record.log.extend(later.log.iter().take(room).cloned());
    record.actions = action_tags(&record.log);
    record.queue_id = record.queue_id.or(later.queue_id);
    record.champion_id = record.champion_id.or(later.champion_id);
    record.puuid = record.puuid.take().or_else(|| later.puuid.clone());
    record.ranking_save = record.ranking_save.take().or_else(|| later.ranking_save.clone());
}

/// Appends one record; if the file then holds more than `keep` records, it is
/// rewritten with the last `keep`. A game already in the file (the client or the
/// app restarted while it ran) is merged into its record instead, so it is
/// never counted twice.
pub fn append_record(
    path: &std::path::Path,
    record: &MatchRecord,
    keep: usize,
) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    if reached_game(record) {
        let mut records = read_records(path);
        if let Some(known) = records
            .iter_mut()
            .rev()
            .find(|known| known.game_id == record.game_id && reached_game(known))
        {
            merge_same_game(known, record);
            return write_records(path, &records, keep);
        }
    }
    let mut line = serde_json::to_string(record).map_err(std::io::Error::other)?;
    line.push('\n');
    {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .append(true)
            .open(path)?;
        // A crash can leave the last line cut short; start on a fresh one.
        if file.seek(SeekFrom::End(0))? > 0 {
            file.seek(SeekFrom::End(-1))?;
            let mut last = [0];
            file.read_exact(&mut last)?;
            if last != *b"\n" {
                line.insert(0, '\n');
            }
        }
        file.write_all(line.as_bytes())?;
    }
    let records = read_records(path);
    if records.len() > keep {
        write_records(path, &records, keep)?;
    }
    Ok(())
}

/// Saves the open record before the app exits, so a game still running is not
/// lost: its result is filled once a client is back, and [`append_record`] folds
/// in the rest when the app reopens during the same game. Only a game that
/// started and has its id is kept; an unfinished champ select is not a dodge.
/// True when a record was written.
pub fn save_open_record(
    collector: &mut MatchCollector,
    path: &std::path::Path,
    keep: usize,
) -> std::io::Result<bool> {
    match collector.finish() {
        Some(record) if reached_game(&record) => append_record(path, &record, keep).map(|()| true),
        _ => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(kind: &str, title: &str) -> LogLine {
        LogLine {
            date: "2026-11-25".to_string(),
            time: "20:31:05".to_string(),
            kind: kind.to_string(),
            title: title.to_string(),
            reason: String::new(),
        }
    }

    #[test]
    fn test_record_puuid_names_the_account_that_played() {
        let mut mine = sample_record(Some(1), MatchResult::Win);
        mine.puuid = Some("alt-account".to_string());
        let legacy = sample_record(Some(2), MatchResult::Win);
        let mut blank = sample_record(Some(3), MatchResult::Win);
        blank.puuid = Some(String::new());
        let records = vec![mine, legacy, blank];
        assert_eq!(record_puuid(&records, 1), Some("alt-account"));
        assert_eq!(record_puuid(&records, 2), None, "pre-0.5 record falls back to the current account");
        assert_eq!(record_puuid(&records, 3), None);
        assert_eq!(record_puuid(&records, 9), None);
    }

    #[test]
    fn test_claim_records_tags_legacy_games_of_the_logged_in_account_only() {
        let me = |name: &str| GameDetail {
            version: DETAIL_VERSION,
            duration_sec: 1,
            players: vec![PlayerStats { is_me: true, name: name.to_string(), ..fixture_detail("puuid-6").players[0].clone() }],
        };
        let listed = sample_record(Some(1), MatchResult::Win); // in the account's match list
        let mut by_name = sample_record(Some(2), MatchResult::Loss);
        by_name.detail = Some(me("主帳號#TW2"));
        let mut alt = sample_record(Some(3), MatchResult::Win);
        alt.detail = Some(me("分身#TW2"));
        let mut tagged = sample_record(Some(4), MatchResult::Win);
        tagged.puuid = Some("alt-puuid".to_string());
        let dodge = sample_record(None, MatchResult::NotPlayed);
        let mut records = vec![listed, by_name, alt, tagged, dodge];
        assert!(records.iter().filter(|r| needs_owner(r)).count() == 3);
        let listed_ids: std::collections::HashSet<i64> = [1, 4].into_iter().collect();
        assert!(claim_records(&mut records, &listed_ids, "main-puuid", "主帳號#TW2"));
        let owners: Vec<Option<&str>> = records.iter().map(|r| r.puuid.as_deref()).collect();
        assert_eq!(owners, vec![Some("main-puuid"), Some("main-puuid"), None, Some("alt-puuid"), None]);
        assert!(!claim_records(&mut records, &listed_ids, "main-puuid", "主帳號#TW2"), "nothing left to claim");
        assert!(!claim_records(&mut records, &listed_ids, "", ""), "no account, no claim");
    }

    #[test]
    fn test_puuid_round_trips_and_old_lines_still_parse() {
        let mut record = sample_record(Some(1), MatchResult::Loss);
        record.puuid = Some("p-1".to_string());
        let line = serde_json::to_string(&record).unwrap();
        assert!(line.contains("\"puuid\":\"p-1\""));
        let back: MatchRecord = serde_json::from_str(&line).unwrap();
        assert_eq!(back.puuid.as_deref(), Some("p-1"));
        let old = serde_json::to_string(&sample_record(Some(2), MatchResult::Win)).unwrap();
        assert!(!old.contains("puuid"), "no puuid key is written when unknown");
        let parsed: MatchRecord = serde_json::from_str(&old).unwrap();
        assert_eq!(parsed.puuid, None);
    }

    #[test]
    fn test_the_active_ranking_save_is_kept_on_the_record() {
        let mut collector = MatchCollector::new();
        collector.set_ranking_save(Some("ignored".to_string())); // nothing open yet
        collector.start("2026-12-21", "01:40:00", Some(450));
        collector.set_ranking_save(Some("tmp".to_string()));
        let record = collector.finish().unwrap();
        assert_eq!(record.ranking_save.as_deref(), Some("tmp"));
        let line = serde_json::to_string(&record).unwrap();
        assert!(line.contains("\"rankingSave\":\"tmp\""), "{line}");
        let old = serde_json::to_string(&sample_record(Some(2), MatchResult::Win)).unwrap();
        assert!(!old.contains("rankingSave"), "no key when no save was active");
        let parsed: MatchRecord = serde_json::from_str(&old).unwrap();
        assert_eq!(parsed.ranking_save, None, "older lines still parse");
    }

    fn sample_record(game_id: Option<i64>, result: MatchResult) -> MatchRecord {
        MatchRecord {
            game_id,
            date: "2026-11-25".to_string(),
            time: "20:31:05".to_string(),
            queue_id: Some(2400),
            champion_id: None,
            puuid: None,
            result,
            actions: Vec::new(),
            log: Vec::new(),
            detail: None,
            ranking_save: None,
        }
    }

    /// Unique scratch dir per test so parallel runs never share a file.
    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("lolafk-match-history-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn games_payload() -> serde_json::Value {
        json!({ "games": { "games": [
            { "gameId": 464551151, "queueId": 2400,
              "participants": [ { "championId": 143, "stats": { "win": true } } ] },
            { "gameId": 464551152, "queueId": 450,
              "participants": [ { "championId": 99, "stats": { "win": false } } ] },
        ] } })
    }

    #[test]
    fn test_select_champion_follows_swaps_and_freezes_at_game_start() {
        let mut collector = MatchCollector::new();
        collector.set_select_champion(99);
        assert!(collector.current().is_none(), "nothing is recorded while no record is open");
        collector.start("2026-12-31", "20:00:00", Some(2400));
        for id in [99, 222, 0] {
            collector.set_select_champion(id);
        }
        assert_eq!(collector.current().unwrap().champion_id, Some(222));
        collector.mark_game_started(Some(7));
        collector.set_select_champion(103);
        assert_eq!(collector.current().unwrap().champion_id, Some(222));
    }

    #[test]
    fn test_finish_marks_not_played_without_game_start() {
        let mut collector = MatchCollector::new();
        assert!(!collector.is_open());
        assert!(
            collector
                .start("2026-11-25", "20:31:05", Some(2400))
                .is_none()
        );
        assert!(collector.is_open());

        let record = collector.finish().unwrap();
        assert_eq!(record.result, MatchResult::NotPlayed);
        assert_eq!(record.game_id, None);
        assert_eq!(record.date, "2026-11-25");
        assert_eq!(record.time, "20:31:05");
        assert_eq!(record.queue_id, Some(2400));
        assert!(!collector.is_open());
        assert!(collector.finish().is_none());
    }

    #[test]
    fn test_missing_game_id_only_after_game_start_without_id() {
        let mut c = MatchCollector::new();
        assert!(!c.missing_game_id(), "nothing open");
        c.start("2026-12-21", "12:00:00", Some(2400));
        assert!(!c.missing_game_id(), "champ select only: a dodge needs no id");
        c.mark_game_started(None);
        assert!(c.missing_game_id());
        c.mark_game_started(Some(42));
        assert!(!c.missing_game_id());
        assert_eq!(c.finish().unwrap().game_id, Some(42));
    }

    #[test]
    fn test_finish_keeps_game_id_after_game_start() {
        let mut collector = MatchCollector::new();
        collector.start("2026-11-25", "20:31:05", None);
        collector.mark_game_started(Some(464551151));
        collector.mark_game_started(None); // does not clear
        collector.mark_game_started(Some(464551152)); // later Some overwrites

        let record = collector.finish().unwrap();
        assert_eq!(record.result, MatchResult::Unknown);
        assert_eq!(record.game_id, Some(464551152));
    }

    #[test]
    fn test_record_log_is_noop_without_open_record_and_caps_lines() {
        let mut collector = MatchCollector::new();
        collector.record_log(line("act", "已自動換成板凳英雄")); // no open record
        assert!(!collector.is_open());

        collector.start("2026-11-25", "20:31:05", None);
        for i in 0..(MAX_LOG_LINES + 5) {
            collector.record_log(LogLine {
                time: format!("20:31:{i:02}"),
                ..line("sys", "x")
            });
        }
        let record = collector.finish().unwrap();
        assert_eq!(record.log.len(), MAX_LOG_LINES);
        assert_eq!(record.log[0].time, "20:31:00");
        assert_eq!(
            record.log[MAX_LOG_LINES - 1].time,
            format!("20:31:{:02}", MAX_LOG_LINES - 1)
        );
    }

    #[test]
    fn test_start_while_open_returns_previous_record_finished() {
        let mut collector = MatchCollector::new();
        collector.start("2026-11-25", "20:31:05", Some(2400));
        collector.mark_game_started(Some(464551151));

        let previous = collector.start("2026-11-25", "21:02:00", Some(450));
        let previous = previous.expect("open record is returned finished");
        assert_eq!(previous.result, MatchResult::Unknown);
        assert_eq!(previous.game_id, Some(464551151));
        assert_eq!(previous.time, "20:31:05");

        // The new record starts empty and unplayed.
        let current = collector.finish().unwrap();
        assert_eq!(current.time, "21:02:00");
        assert_eq!(current.queue_id, Some(450));
        assert_eq!(current.game_id, None);
        assert_eq!(current.result, MatchResult::NotPlayed);
    }

    #[test]
    fn test_set_champion_ignores_invalid_ids_and_overwrites() {
        let mut collector = MatchCollector::new();
        collector.set_champion(143); // no open record

        collector.start("2026-11-25", "20:31:05", None);
        collector.set_champion(0);
        collector.set_champion(-5);
        assert_eq!(collector.finish().unwrap().champion_id, None);

        collector.start("2026-11-25", "21:02:00", None);
        collector.set_champion(143);
        collector.set_champion(99); // a later valid id overwrites
        assert_eq!(collector.finish().unwrap().champion_id, Some(99));
    }

    #[test]
    fn test_action_tags_use_only_act_lines_in_fixed_order() {
        let log = vec![
            line("act", "已自動帶上召喚師技能"),
            line("act", "已自動選擇開局英雄卡"),
            line("act", "已手動同意隊友換角"),
            line("act", "已從板凳秒換偏好英雄"),
            line("act", "已自動換成板凳英雄"), // same tag again
            line("sys", "已手動搶下板凳英雄"), // wrong kind
            line("act", "已自動接受對戰"),     // unmapped title
        ];
        assert_eq!(
            action_tags(&log),
            vec!["搶到板凳", "換角", "選卡", "帶技能"]
        );
    }

    #[test]
    fn test_action_tags_ignore_other_kinds_and_titles() {
        let log = vec![
            line("skip", "已自動換成板凳英雄"),
            line("act", "已自動接受對戰"),
            line("act", ""),
        ];
        assert!(action_tags(&log).is_empty());
        assert!(action_tags(&[]).is_empty());
    }

    #[test]
    fn test_action_tags_map_every_listed_title() {
        let cases = [
            ("已自動換成板凳英雄", "搶到板凳"),
            ("已從板凳秒換偏好英雄", "搶到板凳"),
            ("已手動搶下板凳英雄", "搶到板凳"),
            ("已手動同意隊友換角", "換角"),
            ("已自動選擇開局英雄卡", "選卡"),
            ("已選擇開局英雄卡", "選卡"),
            ("已自動帶上召喚師技能", "帶技能"),
        ];
        for (title, tag) in cases {
            assert_eq!(action_tags(&[line("act", title)]), vec![tag], "{title}");
        }
    }

    #[test]
    fn test_apply_match_history_fills_result_and_missing_ids() {
        let mut records = vec![
            sample_record(Some(464551151), MatchResult::Unknown),
            sample_record(Some(464551152), MatchResult::Unknown),
        ];
        assert!(apply_match_history(&mut records, &games_payload()));
        assert_eq!(records[0].result, MatchResult::Win);
        assert_eq!(records[0].champion_id, Some(143));
        assert_eq!(records[1].result, MatchResult::Loss);
        assert_eq!(records[1].champion_id, Some(99));
    }

    #[test]
    fn test_apply_match_history_keeps_known_champion_and_queue() {
        let mut records = vec![MatchRecord {
            champion_id: Some(7),
            puuid: None,
            queue_id: Some(450),
            ..sample_record(Some(464551151), MatchResult::Unknown)
        }];
        assert!(apply_match_history(&mut records, &games_payload()));
        assert_eq!(records[0].result, MatchResult::Win);
        assert_eq!(records[0].champion_id, Some(7));
        assert_eq!(records[0].queue_id, Some(450));
    }

    #[test]
    fn test_apply_match_history_leaves_other_records_alone() {
        let mut records = vec![
            sample_record(Some(464551151), MatchResult::Win), // already decided
            sample_record(Some(999), MatchResult::Unknown),   // not in history
            sample_record(None, MatchResult::Unknown),        // no game id
            sample_record(Some(464551152), MatchResult::NotPlayed),
        ];
        let before = records.clone();
        assert!(!apply_match_history(&mut records, &games_payload()));
        assert_eq!(records, before);
    }

    #[test]
    fn test_apply_match_history_ignores_malformed_payloads() {
        let mut records = vec![sample_record(Some(464551151), MatchResult::Unknown)];
        let before = records.clone();
        let payloads = [
            json!("not a payload"),
            json!({}),
            json!({ "games": null }),
            json!({ "games": { "games": {} } }),
            json!({ "games": { "games": [ { "gameId": "464551151" } ] } }),
            json!({ "games": { "games": [ { "gameId": 464551151, "participants": [] } ] } }),
            json!({ "games": { "games": [
                { "gameId": 464551151, "participants": [ { "stats": {} } ] }
            ] } }),
        ];
        for payload in payloads {
            assert!(!apply_match_history(&mut records, &payload), "{payload}");
            assert_eq!(records, before, "{payload}");
        }
    }

    #[test]
    fn test_append_record_trims_to_keep() {
        let dir = temp_dir("append-trim");
        let path = dir.join("match-history.jsonl");
        for i in 0..5 {
            let mut record = sample_record(Some(i), MatchResult::Win);
            record.time = format!("20:0{i}:00");
            append_record(&path, &record, 3).unwrap();
        }
        let records = read_records(&path);
        assert_eq!(
            records.iter().map(|r| r.game_id).collect::<Vec<_>>(),
            vec![Some(2), Some(3), Some(4)]
        );
        assert_eq!(records[0].time, "20:02:00");
        assert_eq!(records[2].time, "20:04:00");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_read_records_skips_corrupt_lines_and_missing_file() {
        let dir = temp_dir("read-corrupt");
        assert!(read_records(&dir.join("nothing.jsonl")).is_empty());

        let path = dir.join("match-history.jsonl");
        std::fs::create_dir_all(&dir).unwrap();
        let first = serde_json::to_string(&sample_record(Some(1), MatchResult::Win)).unwrap();
        let second = serde_json::to_string(&sample_record(Some(2), MatchResult::Loss)).unwrap();
        std::fs::write(&path, format!("{first}\nnot json\n\n{second}\n")).unwrap();
        let records = read_records(&path);
        assert_eq!(
            records.iter().map(|r| r.game_id).collect::<Vec<_>>(),
            vec![Some(1), Some(2)]
        );
        assert_eq!(records[1].result, MatchResult::Loss);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_write_records_keeps_last_and_creates_parents() {
        let dir = temp_dir("write-keep");
        let path = dir.join("nested").join("match-history.jsonl");
        let records = (0..4)
            .map(|i| sample_record(Some(i), MatchResult::Win))
            .collect::<Vec<_>>();
        write_records(&path, &records, 2).unwrap();
        assert_eq!(
            read_records(&path)
                .iter()
                .map(|r| r.game_id)
                .collect::<Vec<_>>(),
            vec![Some(2), Some(3)]
        );
        // One JSON object per line.
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.lines().count(), 2);
        assert!(
            text.lines()
                .all(|line| serde_json::from_str::<serde_json::Value>(line).is_ok())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_match_record_serializes_camel_case() {
        let record = MatchRecord {
            game_id: Some(464551151),
            queue_id: Some(2400),
            champion_id: Some(143),
            puuid: None,
            result: MatchResult::Win,
            actions: vec!["搶到板凳".to_string()],
            log: vec![line("act", "已自動換成板凳英雄")],
            ..sample_record(Some(464551151), MatchResult::Win)
        };
        let value = serde_json::to_value(&record).unwrap();
        assert_eq!(value["gameId"], 464551151);
        assert_eq!(value["queueId"], 2400);
        assert_eq!(value["championId"], 143);
        assert_eq!(value["result"], "win");
        assert_eq!(value["actions"][0], "搶到板凳");
        assert_eq!(value["log"][0]["kind"], "act");
        assert_eq!(value["log"][0]["title"], "已自動換成板凳英雄");
        assert!(value.get("game_id").is_none());

        // Round-trips back to the same record.
        let back: MatchRecord = serde_json::from_value(value).unwrap();
        assert_eq!(back, record);

        for (result, text) in [
            (MatchResult::Win, "win"),
            (MatchResult::Loss, "loss"),
            (MatchResult::NotPlayed, "notPlayed"),
            (MatchResult::Unknown, "unknown"),
        ] {
            assert_eq!(serde_json::to_value(result).unwrap(), json!(text));
        }
    }

    /// One real, anonymized `GET /lol-match-history/v1/games/{gameId}` payload.
    fn fixture() -> serde_json::Value {
        serde_json::from_str(include_str!("testdata/mayhem-game.json")).unwrap()
    }

    fn no_augments() -> std::collections::HashMap<i64, AugmentInfo> {
        std::collections::HashMap::new()
    }

    fn fixture_detail(my_puuid: &str) -> GameDetail {
        parse_game_detail(&fixture(), my_puuid, &no_augments()).expect("fixture parses")
    }

    #[test]
    fn test_parse_game_detail_reads_fixture() {
        let game = fixture();
        let detail = parse_game_detail(&game, "puuid-6", &no_augments()).unwrap();
        assert_eq!(detail.duration_sec, 1127);
        assert_eq!(detail.players.len(), 10);
        assert_eq!(
            detail.players.iter().map(|p| p.team_id).collect::<Vec<_>>(),
            vec![100, 100, 100, 100, 100, 200, 200, 200, 200, 200]
        );

        let mine = detail
            .players
            .iter()
            .filter(|p| p.is_me)
            .collect::<Vec<_>>();
        assert_eq!(mine.len(), 1);
        let me = mine[0];
        assert_eq!(me, &detail.players[5]); // participant 6
        assert_eq!(me.champion_id, 21);
        assert_eq!(me.team_id, 200);
        assert!(me.win);

        let first = &detail.players[0];
        assert!(!first.is_me);
        assert_eq!(first.name, "玩家1#TW2");
        assert_eq!((first.puuid.as_str(), first.summoner_id), ("puuid-1", 1001));
        assert_eq!((first.game_name.as_str(), first.tag_line.as_str()), ("玩家1", "TW2"));
        assert!(detail.players.iter().all(|p| !p.puuid.is_empty() && p.summoner_id > 0));
        assert_eq!(first.champion_id, 64);
        assert_eq!(first.team_id, 100);
        assert!(!first.win);
        assert_eq!(first.level, 18);
        assert_eq!((first.kills, first.deaths, first.assists), (19, 13, 25));
        assert_eq!(first.damage_to_champions, 70805);
        assert_eq!(first.damage_taken, 55052);
        assert_eq!(first.healing, 16145);
        assert_eq!(first.cc_sec, 32);
        assert_eq!(first.gold, 19658);
        assert_eq!(first.items, vec![6692, 226668, 3071, 6333, 3053]);
        assert_eq!(
            first.augments.iter().map(|a| a.id).collect::<Vec<_>>(),
            vec![2141, 1315, 1103, 3263]
        );
        let raw = &game["participants"][0];
        assert_eq!(
            first.spells,
            vec![
                raw["spell1Id"].as_i64().unwrap(),
                raw["spell2Id"].as_i64().unwrap()
            ]
        );
    }

    #[test]
    fn test_parse_game_detail_names_augments_from_table() {
        let mut augments = no_augments();
        augments.insert(
            2141,
            AugmentInfo {
                name: "究極九頭蛇".to_string(),
                rarity: "prismatic".to_string(),
            },
        );
        let detail = parse_game_detail(&fixture(), "puuid-6", &augments).unwrap();
        let picks = &detail.players[0].augments;
        assert_eq!(picks[0].id, 2141);
        assert_eq!(picks[0].name, "究極九頭蛇");
        assert_eq!(picks[0].rarity, "prismatic");
        for pick in &picks[1..] {
            assert_eq!(pick.name, "", "{pick:?}");
            assert_eq!(pick.rarity, "", "{pick:?}");
        }
    }

    #[test]
    fn test_parse_game_detail_unknown_puuid_and_malformed() {
        for puuid in ["puuid-404", ""] {
            let detail = parse_game_detail(&fixture(), puuid, &no_augments()).unwrap();
            assert_eq!(detail.players.len(), 10);
            assert!(detail.players.iter().all(|player| !player.is_me), "{puuid}");
        }

        for payload in [
            json!("not a game"),
            json!([]),
            json!(null),
            json!({}),
            json!({ "participants": null }),
            json!({ "participants": {} }),
            json!({ "participants": [] }),
        ] {
            assert!(
                parse_game_detail(&payload, "puuid-6", &no_augments()).is_none(),
                "{payload}"
            );
        }

        // A participant without stats or identity reads as zeros, never panics.
        let payload = json!({ "gameDuration": "1127", "participants": [ { "participantId": 1 } ] });
        let detail = parse_game_detail(&payload, "puuid-6", &no_augments()).unwrap();
        assert_eq!(detail.duration_sec, 0);
        assert_eq!(detail.players.len(), 1);
        let player = &detail.players[0];
        assert_eq!(player.name, "");
        assert!(!player.win);
        assert!(!player.is_me);
        assert_eq!(player.team_id, 0);
        assert_eq!(player.champion_id, 0);
        assert_eq!(player.level, 0);
        assert_eq!((player.kills, player.deaths, player.assists), (0, 0, 0));
        assert_eq!(player.damage_to_champions, 0);
        assert_eq!(player.damage_taken, 0);
        assert_eq!(player.healing, 0);
        assert_eq!(player.cc_sec, 0);
        assert_eq!(player.gold, 0);
        assert!(player.items.is_empty());
        assert!(player.augments.is_empty());
        assert_eq!(player.spells, vec![0, 0]);
    }

    #[test]
    fn test_parse_game_detail_name_falls_back_to_summoner_name() {
        let payload = json!({
            "participants": [
                { "participantId": 1, "stats": {} },
                { "participantId": 2, "stats": {} },
                { "participantId": 3, "stats": {} },
                { "participantId": 4, "stats": {} },
            ],
            "participantIdentities": [
                { "participantId": 1, "player": { "gameName": "只有名", "tagLine": "" } },
                { "participantId": 2, "player": { "gameName": "", "summonerName": "舊名字" } },
                { "participantId": 3, "player": { "gameName": "", "summonerName": "" } },
                { "participantId": 4 },
            ],
        });
        let detail = parse_game_detail(&payload, "", &no_augments()).unwrap();
        let names = detail
            .players
            .iter()
            .map(|player| player.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(names, vec!["只有名", "舊名字", "", ""]);
    }

    #[test]
    fn test_apply_game_detail_takes_result_and_champion_from_me() {
        // Unknown -> Win, champion overwritten from the player that is me.
        let mut record = MatchRecord {
            champion_id: Some(99),
            puuid: None,
            ..sample_record(Some(466486599), MatchResult::Unknown)
        };
        apply_game_detail(&mut record, fixture_detail("puuid-6"));
        assert_eq!(record.result, MatchResult::Win);
        assert_eq!(record.champion_id, Some(21));
        assert_eq!(record.detail.as_ref().unwrap().players.len(), 10);

        // Loss when my player lost.
        let mut record = sample_record(Some(466486599), MatchResult::Unknown);
        apply_game_detail(&mut record, fixture_detail("puuid-1"));
        assert_eq!(record.result, MatchResult::Loss);
        assert_eq!(record.champion_id, Some(64));

        // NotPlayed keeps its result but still records the detail.
        let mut record = sample_record(Some(466486599), MatchResult::NotPlayed);
        apply_game_detail(&mut record, fixture_detail("puuid-6"));
        assert_eq!(record.result, MatchResult::NotPlayed);
        assert_eq!(record.champion_id, Some(21));
        assert!(record.detail.is_some());

        // No player that is me: only the detail changes.
        let mut record = sample_record(Some(466486599), MatchResult::Unknown);
        let before = record.clone();
        apply_game_detail(&mut record, fixture_detail("puuid-404"));
        assert_eq!(record.result, before.result);
        assert_eq!(record.champion_id, before.champion_id);
        assert!(record.detail.is_some());
    }

    #[test]
    fn test_apply_details_fills_only_matching_records_that_need_one() {
        let mut detailed = sample_record(Some(2), MatchResult::Win);
        detailed.detail = Some(fixture_detail("puuid-6"));
        let mut records = vec![
            sample_record(Some(1), MatchResult::Unknown), // matching, filled
            detailed.clone(),                            // already detailed
            sample_record(Some(3), MatchResult::NotPlayed), // never played
            sample_record(Some(4), MatchResult::Unknown), // no detail supplied
        ];
        assert!(apply_details(
            &mut records,
            vec![(1, fixture_detail("puuid-6")), (3, fixture_detail("puuid-6"))]
        ));
        assert_eq!(records[0].result, MatchResult::Win);
        assert_eq!(records[0].champion_id, Some(21));
        assert_eq!(records[0].detail.as_ref().unwrap().players.len(), 10);
        assert_eq!(records[1], detailed);
        assert_eq!(records[2].result, MatchResult::NotPlayed);
        assert!(records[2].detail.is_none());
        assert!(records[3].detail.is_none());

        // Nothing left to fill: no change is reported.
        let before = records.clone();
        assert!(!apply_details(
            &mut records,
            vec![(1, fixture_detail("puuid-6"))]
        ));
        assert_eq!(records, before);
        assert!(!apply_details(&mut records, Vec::new()));
    }

    #[test]
    fn test_listed_game_ids_reads_the_same_path_as_apply_match_history() {
        assert_eq!(
            listed_game_ids(&games_payload()),
            std::collections::HashSet::from([464551151, 464551152])
        );
        // A non-numeric id is skipped, the rest of the list still counts.
        let mixed = json!({ "games": { "games": [
            { "gameId": 1 }, { "gameId": "2" }, {}
        ] } });
        assert_eq!(
            listed_game_ids(&mixed),
            std::collections::HashSet::from([1])
        );

        for payload in [
            json!("not a payload"),
            json!(null),
            json!({}),
            json!({ "games": null }),
            json!({ "games": { "games": {} } }),
        ] {
            assert!(listed_game_ids(&payload).is_empty(), "{payload}");
        }
    }

    #[test]
    fn test_picked_ids_reads_the_fixture_without_zeros_or_duplicates() {
        let (augments, items) = picked_ids(&fixture());
        assert_eq!(augments.len(), 39);
        assert_eq!(items.len(), 45);
        assert_eq!(augments[0], 2141);
        assert_eq!(items[0], 6692);
        assert!(augments.contains(&2141));
        assert!(items.contains(&226668));
        for id in augments.iter().chain(&items) {
            assert_ne!(*id, 0, "{id}");
        }
        for ids in [&augments, &items] {
            let unique = ids.iter().collect::<std::collections::HashSet<_>>();
            assert_eq!(unique.len(), ids.len(), "{ids:?}");
        }
        // The fixture picks both of these twice; the list keeps one.
        assert_eq!(augments.iter().filter(|id| **id == 3263).count(), 1);
        assert_eq!(items.iter().filter(|id| **id == 2503).count(), 1);
    }

    #[test]
    fn test_picked_ids_ignores_malformed_and_unknown_slots() {
        for payload in [
            json!("not a game"),
            json!({}),
            json!({ "participants": null }),
            json!({ "participants": [] }),
            json!({ "participants": [ {} ] }),
            json!({ "participants": [ { "stats": null } ] }),
        ] {
            assert_eq!(picked_ids(&payload), (Vec::new(), Vec::new()), "{payload}");
        }
        // Slot 7 is not one of the six augments, and zeros are dropped.
        let payload = json!({ "participants": [
            { "stats": { "playerAugment1": 2141, "playerAugment7": 9999, "item0": 0, "item1": 3071 } },
            { "stats": { "playerAugment1": 2141, "item1": 3071 } },
        ] });
        assert_eq!(picked_ids(&payload), (vec![2141], vec![3071]));
    }

    #[test]
    fn test_needs_detail_truth_table() {
        assert!(!needs_detail(&sample_record(None, MatchResult::Unknown)));
        assert!(!needs_detail(&sample_record(None, MatchResult::Win)));
        assert!(needs_detail(&sample_record(Some(1), MatchResult::Unknown)));
        assert!(needs_detail(&sample_record(Some(1), MatchResult::Win)));
        assert!(needs_detail(&sample_record(Some(1), MatchResult::Loss)));
        assert!(!needs_detail(&sample_record(
            Some(1),
            MatchResult::NotPlayed
        )));

        let mut record = sample_record(Some(1), MatchResult::Unknown);
        record.detail = Some(fixture_detail("puuid-6"));
        assert!(!needs_detail(&record));

        // A detail saved before `ccSec` existed (no `version` key) is fetched again,
        // and apply_details replaces it.
        let mut old = sample_record(Some(466486599), MatchResult::Win);
        let mut stale = fixture_detail("puuid-6");
        stale.version = 0;
        old.detail = Some(stale);
        let reread: MatchRecord = serde_json::from_value({
            let mut v = serde_json::to_value(&old).unwrap();
            v["detail"].as_object_mut().unwrap().remove("version");
            v
        })
        .unwrap();
        assert_eq!(reread.detail.as_ref().unwrap().version, 0);
        assert!(needs_detail(&reread));
        let mut records = vec![reread];
        assert!(apply_details(&mut records, vec![(466486599, fixture_detail("puuid-6"))]));
        assert_eq!(records[0].detail.as_ref().unwrap().version, DETAIL_VERSION);
        assert!(!needs_detail(&records[0]));
    }

    #[test]
    fn test_version_2_detail_still_parses_and_is_fetched_again() {
        let mut record = sample_record(Some(1), MatchResult::Win);
        record.detail = Some(fixture_detail("puuid-6"));
        let mut line = serde_json::to_value(&record).unwrap();
        line["detail"]["version"] = json!(2);
        for player in line["detail"]["players"].as_array_mut().unwrap() {
            for key in ["puuid", "summonerId", "gameName", "tagLine"] {
                assert!(player.as_object_mut().unwrap().remove(key).is_some(), "{key} is written");
            }
        }
        let old: MatchRecord = serde_json::from_value(line).unwrap();
        let first = &old.detail.as_ref().unwrap().players[0];
        assert_eq!((first.name.as_str(), first.puuid.as_str(), first.summoner_id), ("玩家1#TW2", "", 0));
        assert!(needs_detail(&old));
    }

    #[test]
    fn test_detail_is_optional_and_serializes_camel_case() {
        // Old lines without `detail` still deserialize, and re-serialize without it.
        let old = json!({ "gameId": 464551151, "date": "2026-11-25", "time": "20:31:05",
            "queueId": 2400, "championId": 143, "result": "win", "actions": [], "log": [] });
        let record: MatchRecord = serde_json::from_value(old).unwrap();
        assert_eq!(record.detail, None);
        let value = serde_json::to_value(&record).unwrap();
        assert!(value.get("detail").is_none(), "{value}");

        // A record with detail round-trips.
        let mut record = sample_record(Some(466486599), MatchResult::Win);
        record.detail = Some(fixture_detail("puuid-6"));
        let value = serde_json::to_value(&record).unwrap();
        assert_eq!(value["detail"]["durationSec"], 1127);
        let me = value["detail"]["players"]
            .as_array()
            .unwrap()
            .iter()
            .find(|player| player["isMe"] == json!(true))
            .expect("one player is me");
        assert_eq!(me["championId"], 21);
        assert_eq!(me["teamId"], 200);
        assert_eq!(value["detail"]["players"][0]["damageToChampions"], 70805);
        assert_eq!(value["detail"]["players"][0]["augments"][0]["id"], 2141);
        assert_eq!(value["detail"]["players"][0]["augments"][0]["rarity"], "");
        assert_eq!(me["spells"], json!([4, 6]));
        assert!(
            value["detail"]["players"][0]
                .get("damage_to_champions")
                .is_none()
        );
        let back: MatchRecord = serde_json::from_value(value).unwrap();
        assert_eq!(back, record);
    }

    #[test]
    fn test_cc_sec_is_optional_and_serializes_camel_case() {
        // A record written before `ccSec` existed still deserializes, as 0.
        let old = json!({ "gameId": 464551151, "date": "2026-11-25", "time": "20:31:05",
            "queueId": 2400, "championId": 143, "result": "win", "actions": [], "log": [],
            "detail": { "durationSec": 1127, "players": [ { "teamId": 100, "win": true,
                "isMe": false, "name": "玩家1#TW2", "championId": 64, "level": 18,
                "kills": 19, "deaths": 13, "assists": 25, "damageToChampions": 70805,
                "damageTaken": 55052, "healing": 16145, "gold": 19658,
                "items": [], "augments": [], "spells": [4, 6] } ] } });
        let record: MatchRecord = serde_json::from_value(old).unwrap();
        let player = &record.detail.as_ref().unwrap().players[0];
        assert_eq!(player.cc_sec, 0);
        // The field is written back in camelCase, so the page reads `ccSec`.
        let value = serde_json::to_value(&record).unwrap();
        assert_eq!(value["detail"]["players"][0]["ccSec"], 0);
        assert!(value["detail"]["players"][0].get("cc_sec").is_none());

        // A record with the field round-trips.
        let mut record = sample_record(Some(466486599), MatchResult::Win);
        record.detail = Some(fixture_detail("puuid-6"));
        let value = serde_json::to_value(&record).unwrap();
        assert_eq!(value["detail"]["players"][0]["ccSec"], 32);
        let back: MatchRecord = serde_json::from_value(value).unwrap();
        assert_eq!(back, record);
    }
    #[test]
    fn test_left_match_list_only_for_games_older_than_the_list() {
        let listed: std::collections::HashSet<i64> = [500, 510, 520].into_iter().collect();
        assert!(left_match_list(400, &listed), "fell out of the last 20 games");
        assert!(!left_match_list(510, &listed), "still listed");
        assert!(!left_match_list(530, &listed), "just ended, not listed yet");
        assert!(!left_match_list(400, &std::collections::HashSet::new()), "an empty list proves nothing");
    }

    #[test]
    fn test_unfillable_records_are_only_dead_unknowns_of_this_account() {
        // The owner's 2026-12-11/12 Mayhem games: played to the end, but the
        // client closed (or the app quit) before their result was fetched, and
        // they later fell out of the client's last 20 games.
        let listed: std::collections::HashSet<i64> = [472_000_000, 473_000_000].into_iter().collect();
        let gone_404: std::collections::HashSet<i64> = [470_901_267, 472_000_000, 474_000_000].into_iter().collect();
        let mine = |game_id: Option<i64>, result: MatchResult| MatchRecord {
            puuid: Some("me".into()),
            ..sample_record(game_id, result)
        };
        let dead = |r: &MatchRecord| is_unfillable(r, &listed, "me", &gone_404);
        assert!(dead(&mine(Some(470_901_267), MatchResult::Unknown)), "left the list, then 404 by id");
        assert!(dead(&mine(None, MatchResult::Unknown)), "no id to look up");

        assert!(
            !is_unfillable(&mine(Some(470_901_267), MatchResult::Unknown), &listed, "me", &Default::default()),
            "not asked by id yet, or the lookup failed: keep it"
        );
        assert!(!dead(&mine(Some(474_000_000), MatchResult::Unknown)), "just ended");
        assert!(!dead(&mine(Some(472_000_000), MatchResult::Unknown)), "still listed");
        assert!(!is_unfillable(&mine(Some(470_901_267), MatchResult::Unknown), &Default::default(), "me", &gone_404));
        assert!(!dead(&mine(Some(470_901_267), MatchResult::Win)));
        assert!(!dead(&mine(None, MatchResult::NotPlayed)), "a dodge stays");
        let detailed = MatchRecord { detail: Some(fixture_detail("me")), ..mine(Some(470_901_267), MatchResult::Unknown) };
        assert!(!dead(&detailed));
        // Another account's list says nothing about this account's games.
        assert!(!is_unfillable(&mine(Some(470_901_267), MatchResult::Unknown), &listed, "alt", &gone_404));
        assert!(!is_unfillable(&mine(Some(470_901_267), MatchResult::Unknown), &listed, "", &gone_404));
        let legacy = sample_record(Some(470_901_267), MatchResult::Unknown);
        assert!(!dead(&legacy), "no account on the record");
    }

    #[test]
    fn test_direct_lookup_asks_only_for_this_accounts_games_off_the_list() {
        let listed: std::collections::HashSet<i64> = [500, 510].into_iter().collect();
        let mine = |game_id: Option<i64>, result: MatchResult| MatchRecord {
            puuid: Some("me".into()),
            ..sample_record(game_id, result)
        };
        let records = vec![
            mine(Some(400), MatchResult::Unknown),
            mine(Some(450), MatchResult::Win),              // result, but no detail yet
            MatchRecord { detail: Some(fixture_detail("me")), ..mine(Some(460), MatchResult::Win) },
            mine(Some(470), MatchResult::NotPlayed),
            mine(None, MatchResult::Unknown),
            mine(Some(505), MatchResult::Unknown),          // inside the list's range
            mine(Some(520), MatchResult::Unknown),          // just ended
            MatchRecord { puuid: Some("alt".into()), ..sample_record(Some(300), MatchResult::Unknown) },
            sample_record(Some(310), MatchResult::Unknown), // no account
        ];
        assert_eq!(direct_lookup_ids(&records, &listed, "me"), vec![450, 400]);
        assert!(direct_lookup_ids(&records, &listed, "").is_empty());
        assert!(direct_lookup_ids(&records, &Default::default(), "me").is_empty());
        let many: Vec<_> = (0..30).map(|i| mine(Some(100 + i), MatchResult::Unknown)).collect();
        let ids = direct_lookup_ids(&many, &listed, "me");
        assert_eq!(ids.len(), MAX_DIRECT_LOOKUPS);
        assert_eq!(ids[0], 129, "newest first");
    }

    #[test]
    fn test_classify_game_lookup_only_trusts_404_and_the_right_game() {
        let game = fixture();
        let id = game["gameId"].as_i64().unwrap();
        assert_eq!(classify_game_lookup(200, Some(game.clone()), id), GameLookup::Found(game.clone()));
        assert_eq!(classify_game_lookup(404, None, id), GameLookup::NotFound);
        assert!(matches!(classify_game_lookup(200, Some(game), id + 1), GameLookup::Failed(_)), "another game");
        assert!(matches!(classify_game_lookup(200, Some(serde_json::json!({})), id), GameLookup::Failed(_)));
        assert!(matches!(classify_game_lookup(200, None, id), GameLookup::Failed(_)));
        assert!(matches!(classify_game_lookup(500, None, id), GameLookup::Failed(_)));
        assert!(matches!(classify_game_lookup(0, None, id), GameLookup::Failed(_)), "no answer");
    }

    #[test]
    fn test_off_list_games_are_filled_by_id_and_only_404s_are_dropped() {
        // Mock of one backfill run on the owner's case: the list holds newer
        // games only; the games endpoint answers per id.
        let fixture_id = fixture()["gameId"].as_i64().unwrap();
        let listed: std::collections::HashSet<i64> = [fixture_id + 10, fixture_id + 20].into_iter().collect();
        let mine = |game_id: i64| MatchRecord {
            puuid: Some("puuid-6".into()),
            ..sample_record(Some(game_id), MatchResult::Unknown)
        };
        let (found, gone, flaky) = (fixture_id, fixture_id - 1, fixture_id - 2);
        let mut records = vec![mine(flaky), mine(gone), mine(found)];
        let lookups = |id: i64| match id {
            id if id == found => classify_game_lookup(200, Some(fixture()), id),
            id if id == gone => classify_game_lookup(404, None, id),
            id => classify_game_lookup(503, None, id),
        };
        let asked = direct_lookup_ids(&records, &listed, "puuid-6");
        assert_eq!(asked, vec![found, gone, flaky]);
        let mut details = Vec::new();
        let mut not_found = std::collections::HashSet::new();
        for id in asked {
            match lookups(id) {
                GameLookup::Found(game) => {
                    details.push((id, parse_game_detail(&game, "puuid-6", &no_augments()).unwrap()))
                }
                GameLookup::NotFound => {
                    not_found.insert(id);
                }
                GameLookup::Failed(_) => {}
            }
        }
        assert!(apply_details(&mut records, details));
        let dropped = take_unfillable(&mut records, &listed, "puuid-6", &not_found);
        assert_eq!(dropped.iter().map(|r| r.game_id).collect::<Vec<_>>(), vec![Some(gone)]);
        let kept: Vec<_> = records.iter().map(|r| (r.game_id, r.result)).collect();
        assert_eq!(kept[0], (Some(flaky), MatchResult::Unknown), "a failed lookup keeps the record");
        assert_eq!(kept[1].0, Some(found));
        assert_ne!(kept[1].1, MatchResult::Unknown, "filled from the game by id");
        assert!(records[1].detail.is_some());
    }

    #[test]
    fn test_backup_records_file_copies_before_pruning() {
        let dir = temp_dir("prune-backup");
        let path = dir.join("match-history.jsonl");
        let record = sample_record(Some(1), MatchResult::Unknown);
        append_record(&path, &record, KEEP_RECORDS).unwrap();
        let copy = backup_records_file(&path, &dir.join("backups"), "20261221-120000", "before-prune").unwrap();
        assert!(copy.ends_with("backups/match-history-20261221-120000-before-prune.jsonl"));
        assert_eq!(read_records(&copy), vec![record]);
        assert!(backup_records_file(&dir.join("missing.jsonl"), &dir.join("backups"), "x", "y").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A handle opened before the rewrite sees the old file only if the rewrite swaps
    /// in a new one. Seeing the new text proves the live file is truncated in place,
    /// so a crash or power cut mid-write loses the whole history.
    #[test]
    fn test_a_history_rewrite_never_truncates_the_live_file() {
        let dir = temp_dir("audit-atomic");
        let path = dir.join("match-history.jsonl");
        let old: Vec<_> = (1..=50).map(|i| sample_record(Some(i), MatchResult::Unknown)).collect();
        write_records(&path, &old, KEEP_RECORDS).unwrap();
        let before = std::fs::read_to_string(&path).unwrap();
        let mut reader = std::fs::File::open(&path).unwrap();
        write_records(&path, &[sample_record(Some(99), MatchResult::Win)], KEEP_RECORDS).unwrap();
        let mut seen = String::new();
        reader.read_to_string(&mut seen).unwrap();
        drop(reader);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(seen.len(), before.len(), "the live file was truncated and rewritten in place");
    }

    /// A crash cut the last line short; the next finished game must still be kept.
    #[test]
    fn test_a_torn_last_line_does_not_swallow_the_next_game() {
        let dir = temp_dir("audit-torn");
        let path = dir.join("match-history.jsonl");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, "{\"gameId\":1,\"date\":\"2026-12-2").unwrap();
        append_record(&path, &sample_record(Some(2), MatchResult::Win), KEEP_RECORDS).unwrap();
        let ids: Vec<_> = read_records(&path).iter().map(|r| r.game_id).collect();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(ids, vec![Some(2)], "the new game was glued to the torn line and lost");
    }

    /// Same crash, but the cut falls inside a Chinese character: the file is no longer
    /// valid UTF-8 as a whole, and every earlier game disappears from the app.
    #[test]
    fn test_a_cut_inside_a_character_does_not_hide_every_game() {
        let dir = temp_dir("audit-utf8");
        let path = dir.join("match-history.jsonl");
        let good: Vec<_> = (1..=50).map(|i| sample_record(Some(i), MatchResult::Win)).collect();
        write_records(&path, &good, KEEP_RECORDS).unwrap();
        let mut bytes = std::fs::read(&path).unwrap();
        bytes.extend_from_slice("{\"champion\":\"努".as_bytes());
        bytes.pop();
        std::fs::write(&path, bytes).unwrap();
        let left = read_records(&path).len();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(left, 50, "one torn character hides all 50 intact games");
    }

    #[test]
    fn test_only_games_of_the_logged_in_account_are_given_up() {
        let owned = |id: i64, puuid: Option<&str>| MatchRecord {
            puuid: puuid.map(str::to_string),
            ..sample_record(Some(id), MatchResult::Unknown)
        };
        let records =
            vec![owned(1, Some("main")), owned(2, Some("alt")), owned(3, None), owned(4, Some("")), owned(50, Some("main"))];
        let listed: std::collections::HashSet<i64> = [10, 50].into_iter().collect();
        assert_eq!(games_to_give_up(&records, &listed, "main"), vec![1, 3, 4]);
        assert_eq!(games_to_give_up(&records, &listed, "alt"), vec![2, 3, 4]);
        assert_eq!(games_to_give_up(&records, &listed, ""), vec![3, 4], "account unknown: judge untagged games only");
    }

    /// One ARAM game as the collector records it, from champ select to its close.
    fn collected(time: &str, title: Option<&str>, champion: i64, game_id: Option<i64>) -> MatchRecord {
        let mut collector = MatchCollector::new();
        collector.start("2026-12-24", time, Some(2400));
        collector.set_puuid(Some("me".to_string()));
        collector.set_champion(champion);
        if let Some(title) = title {
            collector.record_log(line("act", title));
        }
        collector.mark_game_started(game_id);
        collector.finish().unwrap()
    }

    #[test]
    fn test_a_client_restart_mid_game_does_not_split_the_game_in_two() {
        // The client passes through phase None while it restarts, which closes the
        // record; Reconnect then opens another one for the same game.
        let dir = temp_dir("same-game");
        let path = dir.join("match-history.jsonl");
        append_record(&path, &collected("20:00:00", Some("已自動帶上召喚師技能"), 25, Some(7)), 200).unwrap();
        append_record(&path, &collected("20:12:00", Some("已自動換成板凳英雄"), 0, Some(7)), 200).unwrap();
        append_record(&path, &collected("20:40:00", None, 99, Some(8)), 200).unwrap();
        let records = read_records(&path);
        assert_eq!(records.iter().map(|r| r.game_id).collect::<Vec<_>>(), vec![Some(7), Some(8)]);
        assert_eq!(records[0].time, "20:00:00", "champ select start, not the reconnect");
        assert_eq!(records[0].champion_id, Some(25));
        assert_eq!(records[0].log.len(), 2);
        assert_eq!(records[0].actions, vec!["搶到板凳", "帶技能"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_the_same_game_again_keeps_a_result_already_filled() {
        let dir = temp_dir("same-game-filled");
        let path = dir.join("match-history.jsonl");
        append_record(&path, &sample_record(Some(7), MatchResult::Win), 200).unwrap();
        append_record(&path, &collected("20:12:00", None, 25, Some(7)), 200).unwrap();
        let records = read_records(&path);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].result, MatchResult::Win);
        assert_eq!(records[0].champion_id, Some(25), "a missing field is filled in");
        assert_eq!(records[0].puuid.as_deref(), Some("me"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_dodges_and_games_without_an_id_are_never_merged() {
        let dir = temp_dir("no-merge");
        let path = dir.join("match-history.jsonl");
        for record in [
            sample_record(None, MatchResult::NotPlayed),
            sample_record(None, MatchResult::NotPlayed),
            sample_record(None, MatchResult::Unknown),
            sample_record(None, MatchResult::Unknown),
        ] {
            append_record(&path, &record, 200).unwrap();
        }
        assert_eq!(read_records(&path).len(), 4);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_quitting_the_app_mid_game_keeps_the_game() {
        let dir = temp_dir("exit-mid-game");
        let path = dir.join("match-history.jsonl");
        let mut collector = MatchCollector::new();
        collector.start("2026-12-24", "20:00:00", Some(2400));
        collector.record_log(line("act", "已自動帶上召喚師技能"));
        collector.mark_game_started(Some(7));
        assert!(save_open_record(&mut collector, &path, 200).unwrap());
        assert!(!collector.is_open());
        // Reopened in the same game: still one record, with its champ select kept.
        append_record(&path, &collected("20:12:00", None, 25, Some(7)), 200).unwrap();
        let records = read_records(&path);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].time, "20:00:00");
        assert_eq!(records[0].result, MatchResult::Unknown, "filled by the next backfill");
        assert_eq!(records[0].actions, vec!["帶技能"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_quitting_the_app_outside_a_game_records_nothing() {
        let dir = temp_dir("exit-champ-select");
        let path = dir.join("match-history.jsonl");
        let mut collector = MatchCollector::new();
        assert!(!save_open_record(&mut collector, &path, 200).unwrap());
        collector.start("2026-12-24", "20:00:00", Some(2400));
        assert!(!save_open_record(&mut collector, &path, 200).unwrap());
        // Started, but the id is unknown: the result could never be filled.
        collector.start("2026-12-24", "20:05:00", Some(2400));
        collector.mark_game_started(None);
        assert!(!save_open_record(&mut collector, &path, 200).unwrap());
        assert!(read_records(&path).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
