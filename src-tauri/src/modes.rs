//! Queue categories and the single per-feature mode gate.
//!
//! `queue_kind` is the only place that maps a queue id to a category; the UI
//! only shows the ids. `feature_allows` is the only place that decides whether
//! an automation may run in a category. Custom is always off; ranked is an
//! opt-in chip that only ever covers the ready-check accept (and its minimize).

use crate::config::AppConfig;
use serde::{Deserialize, Deserializer, Serializer};

/// The queue the client is in, as read from the gameflow session or lobby.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct QueueInfo {
    pub id: Option<i32>,
    /// `gameData.queue.isRanked` (or the lobby's `gameConfig.isRanked`).
    pub is_ranked: bool,
}

impl QueueInfo {
    pub fn kind(self) -> QueueKind {
        queue_kind(self.id, self.is_ranked)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueKind {
    Aram,
    Mayhem,
    Normal,
    Arena,
    Other,
    Unknown,
    Ranked,
    Custom,
}

impl QueueKind {
    /// Id stored in `mode_scope` / `accept_modes`; custom is never stored.
    pub fn id(self) -> &'static str {
        match self {
            QueueKind::Aram => "aram",
            QueueKind::Mayhem => "mayhem",
            QueueKind::Normal => "normal",
            QueueKind::Arena => "arena",
            QueueKind::Other => "other",
            QueueKind::Unknown => "unknown",
            QueueKind::Ranked => "ranked",
            QueueKind::Custom => "custom",
        }
    }

    /// Name shown in the tray and in the log.
    pub fn label(self) -> &'static str {
        match self {
            QueueKind::Aram => "ARAM",
            QueueKind::Mayhem => "Mayhem",
            QueueKind::Normal => "一般",
            QueueKind::Arena => "競技場",
            QueueKind::Other => "其他",
            QueueKind::Unknown => "無法判定",
            QueueKind::Ranked => "積分",
            QueueKind::Custom => "自訂／練習",
        }
    }
}

/// Categories a player can pick on the mode row, in display order.
pub const SELECTABLE_KINDS: [QueueKind; 6] = [
    QueueKind::Aram,
    QueueKind::Mayhem,
    QueueKind::Normal,
    QueueKind::Arena,
    QueueKind::Other,
    QueueKind::Ranked,
];

/// Unrecognized queue IDs are Other; a missing ID is ineligible even when the
/// ranked flag is set, so nothing is accepted until the queue can be read.
pub fn queue_kind(queue_id: Option<i32>, is_ranked: bool) -> QueueKind {
    let Some(id) = queue_id else {
        return QueueKind::Unknown;
    };
    if is_ranked {
        return QueueKind::Ranked;
    }
    if crate::is_mayhem_queue(Some(id)) {
        return QueueKind::Mayhem;
    }
    if crate::is_aram_queue(Some(id)) {
        return QueueKind::Aram;
    }
    match id {
        // Solo/duo, flex, ranked TFT (standard, hyper roll, double up).
        420 | 440 | 1100 | 1130 | 1160 => QueueKind::Ranked,
        // Swiftplay, quickplay, blind, draft, co-op vs AI.
        480 | 490 | 430 | 400 | 870 | 880 | 890 => QueueKind::Normal,
        1700 | 1710 => QueueKind::Arena,
        // Custom lobbies, Practice Tool and tutorial-like rooms.
        i32::MIN..=0 | 3100..=3199 => QueueKind::Custom,
        _ => QueueKind::Other,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Feature {
    AutoAccept,
    /// Minimize the client on ready check and after accepting.
    AcceptMinimize,
    ChampSelectMinimize,
    AutoHonorParty,
    /// Skip the stats screen / close the pre-end-of-game screens.
    AutoPlayAgain,
    AutoStartQueue,
    /// Every champ select automation: spells, card, bench, trade and chat.
    ChampSelect,
    FfReminder,
}

/// `feature_mode_overrides` keys. The page has one mode row only; an
/// override is a legacy per-feature rule that `unify_mode_scope` folds into
/// the row when a file is loaded.
pub const OVERRIDE_AUTO_ACCEPT: &str = "auto_accept";
pub const OVERRIDE_MINIMIZE: &str = "minimize_client";
pub const OVERRIDE_HONOR: &str = "auto_honor_party";
pub const OVERRIDE_PLAY_AGAIN: &str = "auto_play_again";
pub const OVERRIDE_START_QUEUE: &str = "auto_start_queue";
pub const OVERRIDE_CHAMP_SELECT: &str = "champ_select";
pub const OVERRIDE_FF_REMINDER: &str = "ff_reminder";

/// Ranked only ever gets the ready-check accept and the minimize with it.
const ACCEPT_KINDS: &[QueueKind] = &SELECTABLE_KINDS;
const ALL_FIVE: &[QueueKind] = &[
    QueueKind::Aram,
    QueueKind::Mayhem,
    QueueKind::Normal,
    QueueKind::Arena,
    QueueKind::Other,
];
const ARAM_MAYHEM: &[QueueKind] = &[QueueKind::Aram, QueueKind::Mayhem];
const NO_OTHER: &[QueueKind] = &[QueueKind::Aram, QueueKind::Mayhem, QueueKind::Normal, QueueKind::Arena];

/// Categories an override row can pick; unknown keys support nothing.
pub fn override_supported(key: &str) -> &'static [QueueKind] {
    match key {
        OVERRIDE_AUTO_ACCEPT | OVERRIDE_MINIMIZE => ACCEPT_KINDS,
        OVERRIDE_PLAY_AGAIN => ALL_FIVE,
        OVERRIDE_HONOR | OVERRIDE_START_QUEUE => NO_OTHER,
        OVERRIDE_CHAMP_SELECT | OVERRIDE_FF_REMINDER => ARAM_MAYHEM,
        _ => &[],
    }
}

impl Feature {
    /// Categories this feature can ever run in.
    pub fn supported(self) -> &'static [QueueKind] {
        match self {
            Feature::AutoAccept | Feature::AcceptMinimize => ACCEPT_KINDS,
            Feature::AutoPlayAgain => ALL_FIVE,
            Feature::AutoHonorParty | Feature::AutoStartQueue => NO_OTHER,
            // Players pick or ban by hand in normal / arena; champ select
            // automation and the surrender reminder stay ARAM / Mayhem.
            Feature::ChampSelectMinimize | Feature::ChampSelect | Feature::FfReminder => ARAM_MAYHEM,
        }
    }
}

/// The modes a row uses: its override when present, else the global scope.
pub fn row_modes<'a>(cfg: &'a AppConfig, key: &str) -> &'a [String] {
    match cfg.feature_mode_overrides.get(key) {
        Some(list) if !list.is_empty() => list,
        _ => &cfg.mode_scope,
    }
}

fn row_has(cfg: &AppConfig, key: &str, kind: QueueKind) -> bool {
    row_modes(cfg, key).iter().any(|m| m == kind.id())
}

/// Whether `feature` may run in `kind`. Custom and unknown queues are always
/// off; ranked only for the accept features. On/off switches are checked by
/// the callers.
pub fn feature_allows(cfg: &AppConfig, feature: Feature, kind: QueueKind) -> bool {
    if !feature.supported().contains(&kind) {
        return false;
    }
    match feature {
        Feature::AutoAccept => row_has(cfg, OVERRIDE_AUTO_ACCEPT, kind),
        // Follows auto accept; a minimize override narrows it further.
        Feature::AcceptMinimize => {
            row_has(cfg, OVERRIDE_AUTO_ACCEPT, kind)
                && (!cfg.feature_mode_overrides.contains_key(OVERRIDE_MINIMIZE)
                    || row_has(cfg, OVERRIDE_MINIMIZE, kind))
        }
        Feature::ChampSelectMinimize => row_has(cfg, OVERRIDE_MINIMIZE, kind),
        Feature::AutoHonorParty => row_has(cfg, OVERRIDE_HONOR, kind),
        Feature::AutoPlayAgain => row_has(cfg, OVERRIDE_PLAY_AGAIN, kind),
        Feature::AutoStartQueue => row_has(cfg, OVERRIDE_START_QUEUE, kind),
        Feature::ChampSelect => row_has(cfg, OVERRIDE_CHAMP_SELECT, kind),
        Feature::FfReminder => row_has(cfg, OVERRIDE_FF_REMINDER, kind),
    }
}

/// Mode model written by this build: one mode row governs every feature and
/// no hidden per-feature rule is left behind. Files without it ran champ
/// select and the surrender reminder in ARAM / Mayhem whatever the mode row
/// said; model 2 files may still carry legacy overrides the page cannot show.
pub const MODE_MODEL: u32 = 3;

const ALL_FEATURES: [Feature; 8] = [
    Feature::AutoAccept,
    Feature::AcceptMinimize,
    Feature::ChampSelectMinimize,
    Feature::AutoHonorParty,
    Feature::AutoPlayAgain,
    Feature::AutoStartQueue,
    Feature::ChampSelect,
    Feature::FfReminder,
];

/// Whether the feature's own switches are on (the master switch aside).
pub(super) fn feature_enabled(cfg: &AppConfig, feature: Feature) -> bool {
    let champ_select = |s: &crate::config::ModeSettings| s.auto_card_select || s.auto_bench_swap || s.auto_trade;
    match feature {
        Feature::AutoAccept => cfg.auto_accept,
        Feature::AcceptMinimize => cfg.auto_accept && cfg.accept_minimize_client,
        Feature::ChampSelectMinimize => cfg.champ_select_minimize_client,
        Feature::AutoHonorParty => cfg.auto_honor_party,
        Feature::AutoPlayAgain => cfg.auto_play_again,
        Feature::AutoStartQueue => cfg.auto_start_queue,
        Feature::ChampSelect => {
            cfg.auto_summoner_spells
                || cfg.auto_chat_on_swap
                || champ_select(&cfg.aram_settings)
                || champ_select(&cfg.mayhem_settings)
        }
        Feature::FfReminder => cfg.ff_reminder,
    }
}

/// Categories `feature` runs in under `cfg`.
pub fn effective_modes(cfg: &AppConfig, feature: Feature) -> Vec<QueueKind> {
    SELECTABLE_KINDS.iter().copied().filter(|k| feature_allows(cfg, feature, *k)).collect()
}

/// Upgrade a file written before `MODE_MODEL` so the visible mode row is the
/// whole truth. The old rules are first written as overrides (champ select and
/// the reminder were always ARAM / Mayhem), which reproduces the old behaviour
/// exactly. If one mode row gives every enabled feature the same modes as
/// before, that row replaces the overrides. Otherwise the row becomes the
/// union of the old row and every enabled feature's modes, so no enabled
/// automation loses a mode, and the overrides are dropped.
pub fn unify_mode_scope(cfg: &mut AppConfig) {
    if cfg.mode_model >= MODE_MODEL {
        return;
    }
    if cfg.mode_model < 2 {
        // No build before model 2 could opt into ranked: start it unticked.
        cfg.mode_scope = without_ranked(normalize_mode_list(&cfg.mode_scope));
        for list in cfg.feature_mode_overrides.values_mut() {
            *list = without_ranked(std::mem::take(list));
        }
        for key in [OVERRIDE_CHAMP_SELECT, OVERRIDE_FF_REMINDER] {
            cfg.feature_mode_overrides
                .entry(key.to_string())
                .or_insert_with(|| ARAM_MAYHEM.iter().map(|k| k.id().to_string()).collect());
        }
    }
    cfg.mode_model = MODE_MODEL;
    if cfg.feature_mode_overrides.is_empty() {
        return;
    }
    let enabled: Vec<(Feature, Vec<QueueKind>)> = ALL_FEATURES
        .iter()
        .filter(|f| feature_enabled(cfg, **f))
        .map(|f| (*f, effective_modes(cfg, *f)))
        .collect();
    let union: Vec<String> = SELECTABLE_KINDS
        .iter()
        .filter(|k| enabled.iter().any(|(_, modes)| modes.contains(k)))
        .map(|k| k.id().to_string())
        .collect();
    let merged = normalize_mode_list(&[cfg.mode_scope.clone(), union.clone()].concat());
    let exact = [cfg.mode_scope.clone(), union].into_iter().find(|candidate| {
        let trial = AppConfig {
            mode_scope: candidate.clone(),
            feature_mode_overrides: Default::default(),
            ..cfg.clone()
        };
        enabled.iter().all(|(f, modes)| effective_modes(&trial, *f) == *modes)
    });
    let folded = exact.is_none();
    cfg.mode_scope = exact.unwrap_or(merged);
    cfg.feature_mode_overrides.clear();
    if folded {
        eprintln!(
            "mode upgrade: folded legacy per-feature modes into the mode row {:?}",
            cfg.mode_scope
        );
    }
}

/// Delayed champ select jobs that re-check their switches before acting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChampJob {
    CardPick,
    BenchSwap,
}

/// Why a delayed champ select job must not act now, or `None` when it may.
/// Called after every wait and before every retry, so turning a switch or a
/// mode off stops a job that was already scheduled.
pub fn champ_job_block(cfg: &AppConfig, queue_id: Option<i32>, job: ChampJob) -> Option<&'static str> {
    if !cfg.master_enabled {
        return Some("自動化總開關已關閉");
    }
    let kind = queue_kind(queue_id, false);
    if !feature_allows(cfg, Feature::ChampSelect, kind) {
        return Some("這個模式已不在自動化範圍");
    }
    let settings = if kind == QueueKind::Mayhem { &cfg.mayhem_settings } else { &cfg.aram_settings };
    match job {
        ChampJob::CardPick if !(settings.auto_card_select && settings.auto_card_execute) => {
            Some("自動選卡已關閉")
        }
        ChampJob::BenchSwap if !(settings.auto_bench_swap && settings.auto_bench_execute) => {
            Some("自動換角已關閉")
        }
        _ => None,
    }
}

/// Whether the surrender reminder may run for a game in `queue`.
pub fn ff_reminder_allowed(cfg: &AppConfig, queue: QueueInfo) -> bool {
    cfg.master_enabled && cfg.ff_reminder && feature_allows(cfg, Feature::FfReminder, queue.kind())
}

fn without_ranked(list: Vec<String>) -> Vec<String> {
    list.into_iter().filter(|m| m != QueueKind::Ranked.id()).collect()
}

/// Category ids in display order, deduped; anything else (custom, legacy
/// names) is dropped.
pub fn normalize_mode_list<S: AsRef<str>>(raw: &[S]) -> Vec<String> {
    SELECTABLE_KINDS
        .iter()
        .filter(|k| raw.iter().any(|m| m.as_ref() == k.id()))
        .map(|k| k.id().to_string())
        .collect()
}

fn within<S: AsRef<str>>(raw: &[S], supported: &[QueueKind]) -> Vec<String> {
    normalize_mode_list(raw)
        .into_iter()
        .filter(|m| supported.iter().any(|k| k.id() == m))
        .collect()
}

/// Clean `mode_scope` / `feature_mode_overrides` and keep `accept_modes`
/// (read by older builds) equal to the auto-accept modes. An override that is
/// empty or the same as the global scope (within what the row supports) is
/// dropped, so only real exceptions are stored.
pub fn sanitize_mode_fields(cfg: &mut AppConfig) {
    cfg.mode_scope = normalize_mode_list(&cfg.mode_scope);
    let scope = cfg.mode_scope.clone();
    cfg.feature_mode_overrides.retain(|key, list| {
        let supported = override_supported(key);
        *list = within(list, supported);
        !list.is_empty() && *list != within(&scope, supported)
    });
    let accept = row_modes(cfg, OVERRIDE_AUTO_ACCEPT).to_vec();
    cfg.accept_modes = normalize_accept_modes(&accept);
}

/// Files written before `mode_scope` existed: the global scope becomes
/// ARAM + Mayhem (what every post-game and minimize feature used), and a
/// different legacy `accept_modes` becomes the auto-accept override, so the
/// upgrade changes no behaviour.
pub fn migrate_mode_fields(fields: &mut serde_json::Map<String, serde_json::Value>) {
    if fields.contains_key("mode_scope") {
        return;
    }
    let scope = vec!["aram".to_string(), "mayhem".to_string()];
    let legacy: Vec<String> = fields
        .get("accept_modes")
        .and_then(|v| v.as_array())
        .map(|list| list.iter().filter_map(|m| m.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let legacy = without_ranked(legacy);
    let accept = normalize_accept_modes(&legacy);
    if accept != scope {
        let overrides = fields
            .entry("feature_mode_overrides")
            .or_insert_with(|| serde_json::json!({}));
        if let Some(map) = overrides.as_object_mut() {
            map.entry(OVERRIDE_AUTO_ACCEPT).or_insert_with(|| serde_json::json!(accept));
        }
    }
    fields.insert("mode_scope".to_string(), serde_json::json!(scope));
}

/// Normalize `accept_modes` to category ids in display order.
///
/// New ids win when any are present. Otherwise legacy values migrate:
/// `ARAM` → aram, `Mayhem` → mayhem, `其他` → normal + arena + other.
/// Custom is dropped, and an empty result means aram + mayhem
/// (the old "empty = ARAM and Mayhem" rule).
pub fn normalize_accept_modes<S: AsRef<str>>(raw: &[S]) -> Vec<String> {
    let has_new = raw.iter().any(|m| {
        let m = m.as_ref();
        SELECTABLE_KINDS.iter().any(|k| k.id() == m) || m == "custom"
    });
    let selected = |kind: QueueKind| {
        raw.iter().any(|m| {
            let m = m.as_ref();
            if has_new {
                m == kind.id()
            } else {
                match kind {
                    QueueKind::Aram => m == "ARAM",
                    QueueKind::Mayhem => m == "Mayhem",
                    QueueKind::Normal | QueueKind::Arena | QueueKind::Other => m == "其他",
                    QueueKind::Unknown | QueueKind::Ranked | QueueKind::Custom => false,
                }
            }
        })
    };
    let list: Vec<String> = SELECTABLE_KINDS
        .iter()
        .filter(|k| selected(**k))
        .map(|k| k.id().to_string())
        .collect();
    if list.is_empty() {
        vec!["aram".to_string(), "mayhem".to_string()]
    } else {
        list
    }
}

/// Stored form: the new ids plus the legacy names an older build still reads.
pub fn accept_modes_for_storage<S: AsRef<str>>(raw: &[S]) -> Vec<String> {
    let mut list = normalize_accept_modes(raw);
    let has = |id: &str| list.iter().any(|m| m == id);
    let mut legacy = Vec::new();
    if has("aram") {
        legacy.push("ARAM");
    }
    if has("mayhem") {
        legacy.push("Mayhem");
    }
    if has("normal") || has("arena") || has("other") {
        legacy.push("其他");
    }
    list.extend(legacy.into_iter().map(String::from));
    list
}

pub fn deserialize_accept_modes<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let raw = Vec::<String>::deserialize(d)?;
    Ok(normalize_accept_modes(&raw))
}

pub fn serialize_accept_modes<S: Serializer>(modes: &[String], s: S) -> Result<S::Ok, S::Error> {
    s.collect_seq(accept_modes_for_storage(modes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queue_kind_table() {
        let cases: &[(Option<i32>, bool, QueueKind)] = &[
            (Some(450), false, QueueKind::Aram),
            (Some(720), false, QueueKind::Aram),
            (Some(3200), false, QueueKind::Aram),
            (Some(2400), false, QueueKind::Mayhem),
            (Some(3270), false, QueueKind::Mayhem),
            (Some(480), false, QueueKind::Normal),
            (Some(490), false, QueueKind::Normal),
            (Some(430), false, QueueKind::Normal),
            (Some(400), false, QueueKind::Normal),
            (Some(870), false, QueueKind::Normal),
            (Some(420), false, QueueKind::Ranked),
            (Some(440), false, QueueKind::Ranked),
            (Some(1100), false, QueueKind::Ranked),
            (Some(1700), false, QueueKind::Arena),
            (Some(1710), false, QueueKind::Arena),
            (Some(3100), false, QueueKind::Custom),
            (Some(3140), false, QueueKind::Custom),
            (Some(-1), false, QueueKind::Custom),
            (Some(0), false, QueueKind::Custom),
            (Some(900), false, QueueKind::Other),
            (None, false, QueueKind::Unknown),
            // isRanked wins over the id table.
            (Some(480), true, QueueKind::Ranked),
            (Some(450), true, QueueKind::Ranked),
            // A missing id is unreadable even with the ranked flag.
            (None, true, QueueKind::Unknown),
        ];
        for &(id, ranked, want) in cases {
            assert_eq!(queue_kind(id, ranked), want, "queue {id:?} ranked={ranked}");
        }
    }

    fn strs(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn accept_modes_migrate_default_legacy_value() {
        assert_eq!(normalize_accept_modes(&["ARAM", "Mayhem"]), strs(&["aram", "mayhem"]));
    }

    #[test]
    fn accept_modes_migrate_legacy_other_to_three_kinds() {
        assert_eq!(
            normalize_accept_modes(&["ARAM", "Mayhem", "其他"]),
            strs(&["aram", "mayhem", "normal", "arena", "other"])
        );
        assert_eq!(normalize_accept_modes(&["其他"]), strs(&["normal", "arena", "other"]));
    }

    #[test]
    fn accept_modes_empty_means_aram_and_mayhem() {
        let empty: [&str; 0] = [];
        assert_eq!(normalize_accept_modes(&empty), strs(&["aram", "mayhem"]));
        assert_eq!(normalize_accept_modes(&["custom"]), strs(&["aram", "mayhem"]));
        assert_eq!(normalize_accept_modes(&["ranked", "custom"]), strs(&["ranked"]));
    }

    #[test]
    fn accept_modes_new_ids_win_keep_ranked_and_drop_custom() {
        assert_eq!(
            normalize_accept_modes(&["other", "normal", "ranked", "custom", "ARAM", "其他"]),
            strs(&["normal", "other", "ranked"])
        );
    }

    #[test]
    fn accept_modes_storage_keeps_legacy_names_and_round_trips() {
        let stored = accept_modes_for_storage(&["normal"]);
        assert_eq!(stored, strs(&["normal", "其他"]));
        assert_eq!(normalize_accept_modes(&stored), strs(&["normal"]));
        let stored = accept_modes_for_storage(&["aram", "mayhem"]);
        assert_eq!(stored, strs(&["aram", "mayhem", "ARAM", "Mayhem"]));
    }

    #[test]
    fn config_json_round_trip_migrates_accept_modes() {
        let cfg: AppConfig = serde_json::from_value(serde_json::json!({
            "accept_modes": ["ARAM", "其他"]
        }))
        .unwrap();
        assert_eq!(cfg.accept_modes, strs(&["aram", "normal", "arena", "other"]));
        let json = serde_json::to_value(&cfg).unwrap();
        assert_eq!(
            json["accept_modes"],
            serde_json::json!(["aram", "normal", "arena", "other", "ARAM", "其他"])
        );
    }

    const ALL_KINDS: [QueueKind; 8] = [
        QueueKind::Aram,
        QueueKind::Mayhem,
        QueueKind::Normal,
        QueueKind::Arena,
        QueueKind::Other,
        QueueKind::Unknown,
        QueueKind::Ranked,
        QueueKind::Custom,
    ];
    const FEATURES: [Feature; 8] = ALL_FEATURES;

    fn cfg_with(scope: &[&str], overrides: &[(&str, &[&str])]) -> AppConfig {
        AppConfig {
            mode_scope: strs(scope),
            feature_mode_overrides: overrides.iter().map(|(k, v)| (k.to_string(), strs(v))).collect(),
            ..AppConfig::default()
        }
    }

    #[test]
    fn feature_matrix_with_every_mode_selected() {
        let cfg = cfg_with(&["aram", "mayhem", "normal", "arena", "other"], &[]);
        for feature in FEATURES {
            for kind in ALL_KINDS {
                use QueueKind::*;
                let want = match (feature, kind) {
                    (_, Unknown | Ranked | Custom) => false,
                    (Feature::AutoAccept | Feature::AcceptMinimize | Feature::AutoPlayAgain, _) => true,
                    (Feature::AutoHonorParty | Feature::AutoStartQueue, Other) => false,
                    (Feature::AutoHonorParty | Feature::AutoStartQueue, _) => true,
                    (Feature::ChampSelectMinimize | Feature::ChampSelect | Feature::FfReminder, Aram | Mayhem) => true,
                    _ => false,
                };
                assert_eq!(feature_allows(&cfg, feature, kind), want, "{feature:?} × {kind:?}");
            }
        }
        // 420 / 440 are ranked: every feature is off even with every mode selected.
        for feature in FEATURES {
            assert!(!feature_allows(&cfg, feature, queue_kind(Some(420), false)));
            assert!(!feature_allows(&cfg, feature, queue_kind(Some(440), false)));
        }
    }

    #[test]
    fn feature_matrix_default_scope_is_aram_mayhem() {
        let cfg = AppConfig::default();
        for feature in FEATURES {
            for kind in ALL_KINDS {
                let want = matches!(kind, QueueKind::Aram | QueueKind::Mayhem);
                assert_eq!(feature_allows(&cfg, feature, kind), want, "{feature:?} × {kind:?}");
            }
        }
    }

    #[test]
    fn ranked_chip_on_covers_only_the_ready_check_accept() {
        let cfg = cfg_with(&["aram", "ranked", "custom"], &[("auto_play_again", &["custom"])]);
        for feature in FEATURES {
            let accept = matches!(feature, Feature::AutoAccept | Feature::AcceptMinimize);
            for ranked in [queue_kind(Some(420), false), queue_kind(Some(440), false), queue_kind(Some(450), true)] {
                assert_eq!(feature_allows(&cfg, feature, ranked), accept, "{feature:?}");
            }
            // Custom can never be selected; an unreadable queue never runs.
            assert!(!feature_allows(&cfg, feature, queue_kind(Some(3140), false)), "{feature:?}");
            assert!(!feature_allows(&cfg, feature, queue_kind(None, true)), "{feature:?}");
        }
        // Only accept and its minimize list ranked as an effective mode.
        assert!(effective_modes(&cfg, Feature::AutoAccept).contains(&QueueKind::Ranked));
        assert!(!effective_modes(&cfg, Feature::AutoPlayAgain).contains(&QueueKind::Ranked));
    }

    #[test]
    fn ranked_chip_off_blocks_every_feature() {
        let cfg = cfg_with(&["aram", "mayhem", "normal", "arena", "other"], &[]);
        for feature in FEATURES {
            assert!(!feature_allows(&cfg, feature, queue_kind(Some(420), false)), "{feature:?}");
            assert!(!feature_allows(&cfg, feature, queue_kind(Some(480), true)), "{feature:?}");
        }
        // A minimize override without ranked keeps ranked accepts in the open.
        let cfg = cfg_with(&["aram", "ranked"], &[("minimize_client", &["aram"])]);
        let solo = queue_kind(Some(420), false);
        assert!(feature_allows(&cfg, Feature::AutoAccept, solo));
        assert!(!feature_allows(&cfg, Feature::AcceptMinimize, solo));
    }

    #[test]
    fn ranked_chip_starts_unticked() {
        assert!(!AppConfig::default().mode_scope.iter().any(|m| m == "ranked"));
        // Pre-mode_scope files, even hand-edited ones.
        for accept in [serde_json::json!(["ARAM", "Mayhem", "其他"]), serde_json::json!(["aram", "ranked", "normal"])] {
            let cfg = load(serde_json::json!({ "accept_modes": accept, "auto_accept": true }));
            assert!(!cfg.mode_scope.iter().any(|m| m == "ranked"), "{:?}", cfg.mode_scope);
            assert!(cfg.feature_mode_overrides.values().flatten().all(|m| m != "ranked"));
            assert!(!feature_allows(&cfg, Feature::AutoAccept, QueueKind::Ranked));
        }
        // Files from before the one-row model (no `mode_model`).
        let cfg = load(serde_json::json!({
            "mode_scope": ["aram", "mayhem", "ranked"],
            "feature_mode_overrides": { "auto_accept": ["normal", "ranked"] },
            "auto_accept": true,
        }));
        assert!(!feature_allows(&cfg, Feature::AutoAccept, QueueKind::Ranked));
        assert!(!cfg.mode_scope.iter().any(|m| m == "ranked"));
        // Opting in survives a save and reload.
        let mut cfg = AppConfig { mode_scope: strs(&["aram", "ranked"]), ..AppConfig::default() };
        cfg.sanitize();
        let again = load(serde_json::to_value(&cfg).unwrap());
        assert_eq!(again.mode_scope, strs(&["aram", "ranked"]));
        assert!(feature_allows(&again, Feature::AutoAccept, QueueKind::Ranked));
    }

    #[test]
    fn overrides_replace_the_global_scope_per_row() {
        let cfg = cfg_with(
            &["aram", "mayhem"],
            &[("auto_accept", &["normal"]), ("auto_start_queue", &["normal", "arena"])],
        );
        let normal = queue_kind(Some(480), false);
        assert!(feature_allows(&cfg, Feature::AutoAccept, normal));
        assert!(!feature_allows(&cfg, Feature::AutoAccept, QueueKind::Aram));
        assert!(feature_allows(&cfg, Feature::AutoStartQueue, QueueKind::Arena));
        assert!(!feature_allows(&cfg, Feature::AutoStartQueue, QueueKind::Aram));
        // Rows without an override follow the global scope.
        assert!(feature_allows(&cfg, Feature::AutoPlayAgain, QueueKind::Aram));
        assert!(!feature_allows(&cfg, Feature::AutoPlayAgain, normal));
        assert!(feature_allows(&cfg, Feature::AutoHonorParty, QueueKind::Mayhem));
    }

    #[test]
    fn accept_minimize_follows_auto_accept_and_minimize_override() {
        let cfg = cfg_with(&["aram", "mayhem"], &[("auto_accept", &["aram", "normal"])]);
        assert!(feature_allows(&cfg, Feature::AcceptMinimize, queue_kind(Some(480), false)));
        assert!(!feature_allows(&cfg, Feature::AcceptMinimize, QueueKind::Mayhem));
        let cfg = cfg_with(
            &["aram", "mayhem"],
            &[("auto_accept", &["aram", "normal"]), ("minimize_client", &["aram"])],
        );
        assert!(!feature_allows(&cfg, Feature::AcceptMinimize, queue_kind(Some(480), false)));
        assert!(feature_allows(&cfg, Feature::AcceptMinimize, QueueKind::Aram));
        assert!(feature_allows(&cfg, Feature::ChampSelectMinimize, QueueKind::Aram));
        assert!(!feature_allows(&cfg, Feature::ChampSelectMinimize, QueueKind::Mayhem));
        // Champ select never minimizes outside ARAM / Mayhem.
        let cfg = cfg_with(&["normal", "arena"], &[]);
        assert!(!feature_allows(&cfg, Feature::ChampSelectMinimize, QueueKind::Normal));
        assert!(!feature_allows(&cfg, Feature::ChampSelectMinimize, QueueKind::Arena));
    }

    #[test]
    fn sanitize_drops_empty_and_same_as_global_overrides() {
        let mut cfg = cfg_with(
            &["mayhem", "custom", "aram", "aram"],
            &[
                ("auto_accept", &["aram", "mayhem"]),
                ("auto_play_again", &[]),
                ("auto_honor_party", &["other", "custom"]),
                ("auto_start_queue", &["normal", "ranked"]),
                ("nonsense", &["aram"]),
            ],
        );
        cfg.sanitize();
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem"]));
        assert_eq!(
            cfg.feature_mode_overrides,
            [("auto_start_queue".to_string(), strs(&["normal"]))].into_iter().collect()
        );
        // Honor has no "other": a global scope with it still equals an
        // override without it.
        let mut cfg = cfg_with(
            &["aram", "mayhem", "normal", "arena", "other"],
            &[("auto_honor_party", &["aram", "mayhem", "normal", "arena"])],
        );
        cfg.sanitize();
        assert!(cfg.feature_mode_overrides.is_empty());
    }

    #[test]
    fn sanitize_keeps_accept_modes_equal_to_auto_accept_row() {
        let mut cfg = cfg_with(&["aram", "mayhem"], &[("auto_accept", &["aram", "normal"])]);
        cfg.accept_modes = strs(&["other"]);
        cfg.sanitize();
        assert_eq!(cfg.accept_modes, strs(&["aram", "normal"]));
        let json = serde_json::to_value(&cfg).unwrap();
        assert_eq!(json["accept_modes"], serde_json::json!(["aram", "normal", "ARAM", "其他"]));
        let mut cfg = cfg_with(&["arena"], &[]);
        cfg.sanitize();
        assert_eq!(cfg.accept_modes, strs(&["arena"]));
    }

    fn load(json: serde_json::Value) -> AppConfig {
        let mut cfg = crate::config::parse_config(&json.to_string()).unwrap();
        cfg.sanitize();
        cfg
    }

    #[test]
    fn migrate_default_legacy_config() {
        let cfg = load(serde_json::json!({ "accept_modes": ["ARAM", "Mayhem"] }));
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem"]));
        assert!(cfg.feature_mode_overrides.is_empty());
        let cfg = load(serde_json::json!({ "auto_accept": true }));
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem"]));
        assert!(cfg.feature_mode_overrides.is_empty());
        let json = serde_json::to_value(&cfg).unwrap();
        assert!(json.get("feature_mode_overrides").is_none());
    }

    #[test]
    fn migrate_legacy_other_merges_when_post_game_is_off() {
        // 0.6.1 file: auto accept everywhere, post-game features off.
        let cfg = load(serde_json::json!({ "accept_modes": ["ARAM", "Mayhem", "其他"] }));
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem", "normal", "arena", "other"]));
        assert!(cfg.feature_mode_overrides.is_empty());
        assert_eq!(cfg.mode_model, MODE_MODEL);
        let normal = queue_kind(Some(480), false);
        assert!(feature_allows(&cfg, Feature::AutoAccept, normal));
        // Champ select and the reminder still only run in ARAM / Mayhem.
        assert!(!feature_allows(&cfg, Feature::ChampSelect, normal));
        assert!(feature_allows(&cfg, Feature::ChampSelect, QueueKind::Aram));
    }

    #[test]
    fn migrate_folds_unequal_rules_into_the_union_row() {
        // Auto accept everywhere, but auto start-queue only ever ran in ARAM /
        // Mayhem: no single row matches, so the row becomes the union and no
        // enabled feature loses a mode.
        let cfg = load(serde_json::json!({
            "accept_modes": ["ARAM", "Mayhem", "其他"],
            "auto_start_queue": true,
            "auto_honor_party": true,
        }));
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem", "normal", "arena", "other"]));
        assert!(cfg.feature_mode_overrides.is_empty());
        assert_eq!(cfg.mode_model, MODE_MODEL);
        let normal = queue_kind(Some(480), false);
        for feature in [Feature::AutoAccept, Feature::AutoStartQueue, Feature::AutoHonorParty, Feature::AutoPlayAgain] {
            assert!(feature_allows(&cfg, feature, normal), "{feature:?}");
            assert!(feature_allows(&cfg, feature, QueueKind::Arena), "{feature:?}");
            assert!(feature_allows(&cfg, feature, QueueKind::Aram), "{feature:?}");
        }
        // Champ select still only runs where it is supported.
        assert!(!feature_allows(&cfg, Feature::ChampSelect, normal));
        assert!(feature_allows(&cfg, Feature::ChampSelect, QueueKind::Aram));
    }

    #[test]
    fn model_two_files_drop_hidden_overrides() {
        // 0.7.x file: model 2 with a pending legacy auto-accept rule.
        let cfg = load(serde_json::json!({
            "mode_scope": ["aram", "mayhem"],
            "feature_mode_overrides": { "auto_accept": ["aram", "mayhem", "normal", "arena", "other"] },
            "auto_accept": true,
            "auto_start_queue": true,
            "mode_model": 2,
        }));
        assert_eq!(cfg.mode_model, MODE_MODEL);
        assert!(cfg.feature_mode_overrides.is_empty());
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem", "normal", "arena", "other"]));
        // What the row shows is exactly what every feature does.
        for feature in FEATURES {
            let modes: Vec<String> = effective_modes(&cfg, feature).iter().map(|k| k.id().to_string()).collect();
            assert_eq!(modes, within(&cfg.mode_scope, feature.supported()), "{feature:?}");
        }
        // Model 2 files never had ranked stripped, and keep an opted-in chip.
        let cfg = load(serde_json::json!({
            "mode_scope": ["aram", "ranked"],
            "feature_mode_overrides": { "auto_play_again": ["normal"] },
            "auto_play_again": true,
            "mode_model": 2,
        }));
        assert_eq!(cfg.mode_scope, strs(&["aram", "normal", "ranked"]));
        assert!(cfg.feature_mode_overrides.is_empty());
        // Equivalent model 2 files keep their row as is.
        let cfg = load(serde_json::json!({
            "mode_scope": ["aram", "mayhem"],
            "feature_mode_overrides": { "auto_accept": ["aram", "normal"] },
            "auto_accept": false,
            "mode_model": 2,
        }));
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem"]));
        assert!(cfg.feature_mode_overrides.is_empty());
    }

    #[test]
    fn migrate_ee9bd86_scope_keeps_champ_select_in_aram_mayhem() {
        // The lolafk preview's own file: a wide scope, no overrides, no model.
        let cfg = load(serde_json::json!({
            "mode_scope": ["aram", "mayhem", "normal", "other"],
            "ff_reminder": true,
            "auto_play_again": true,
        }));
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem", "normal", "other"]));
        assert!(cfg.feature_mode_overrides.is_empty());
        assert!(feature_allows(&cfg, Feature::FfReminder, QueueKind::Mayhem));
        assert!(!feature_allows(&cfg, Feature::FfReminder, QueueKind::Normal));
        assert!(feature_allows(&cfg, Feature::AutoPlayAgain, QueueKind::Normal));
    }

    #[test]
    fn migrate_keeps_old_champ_select_rule_when_scope_dropped_aram() {
        // ee9bd86 ignored the mode row for champ select and the reminder.
        let cfg = load(serde_json::json!({ "mode_scope": ["mayhem"], "ff_reminder": true }));
        assert!(feature_allows(&cfg, Feature::ChampSelect, QueueKind::Aram));
        assert!(feature_allows(&cfg, Feature::FfReminder, QueueKind::Aram));
        // Auto accept widens to ARAM rather than keep a hidden rule.
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem"]));
        assert!(feature_allows(&cfg, Feature::AutoAccept, QueueKind::Aram));
        assert!(cfg.feature_mode_overrides.is_empty());
    }

    #[test]
    fn migrate_overrides_merge_when_equivalent() {
        // ee9bd86 override that one row can express: accept also in normal,
        // and nothing else enabled that would widen.
        let cfg = load(serde_json::json!({
            "mode_scope": ["aram", "mayhem"],
            "feature_mode_overrides": { "auto_accept": ["aram", "mayhem", "normal"] },
        }));
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem", "normal"]));
        assert!(cfg.feature_mode_overrides.is_empty());
    }

    #[test]
    fn migrate_runs_once_and_round_trips() {
        let cfg = load(serde_json::json!({
            "accept_modes": ["ARAM", "Mayhem", "其他"],
            "auto_start_queue": true,
        }));
        let json = serde_json::to_value(&cfg).unwrap();
        assert_eq!(json["mode_model"], serde_json::json!(MODE_MODEL));
        // Older builds still read the auto-accept modes.
        assert_eq!(json["accept_modes"], serde_json::json!(["aram", "mayhem", "normal", "arena", "other", "ARAM", "Mayhem", "其他"]));
        let again = load(json);
        assert_eq!(again.mode_scope, cfg.mode_scope);
        assert!(again.feature_mode_overrides.is_empty());
        // The row governs all features after the user edits it.
        let mut confirmed = again.clone();
        confirmed.mode_scope = strs(&["aram", "normal"]);
        let reloaded = load(serde_json::to_value(&confirmed).unwrap());
        assert!(reloaded.feature_mode_overrides.is_empty());
        assert!(!feature_allows(&reloaded, Feature::ChampSelect, QueueKind::Mayhem));
        assert!(feature_allows(&reloaded, Feature::AutoStartQueue, QueueKind::Normal));
    }

    #[test]
    fn current_model_files_follow_the_mode_row() {
        let cfg = load(serde_json::json!({ "mode_scope": ["mayhem"], "mode_model": MODE_MODEL }));
        assert!(cfg.feature_mode_overrides.is_empty());
        assert!(!feature_allows(&cfg, Feature::ChampSelect, QueueKind::Aram));
        assert!(!feature_allows(&cfg, Feature::FfReminder, QueueKind::Aram));
        assert!(feature_allows(&cfg, Feature::ChampSelect, QueueKind::Mayhem));
        // Fresh installs start on the current model.
        assert_eq!(AppConfig::default().mode_model, MODE_MODEL);
    }

    #[test]
    fn delayed_champ_jobs_recheck_switches_and_modes() {
        let mut cfg = AppConfig::default();
        cfg.aram_settings.auto_card_execute = true;
        cfg.aram_settings.auto_bench_execute = true;
        let aram = Some(450);
        assert_eq!(champ_job_block(&cfg, aram, ChampJob::CardPick), None);
        assert_eq!(champ_job_block(&cfg, aram, ChampJob::BenchSwap), None);
        // Mayhem reads its own settings, where auto execute is still off.
        assert!(champ_job_block(&cfg, Some(2400), ChampJob::CardPick).is_some());
        // Mode unticked while the job waited.
        cfg.mode_scope = strs(&["mayhem"]);
        assert!(champ_job_block(&cfg, aram, ChampJob::CardPick).is_some());
        assert!(champ_job_block(&cfg, aram, ChampJob::BenchSwap).is_some());
        cfg.mode_scope = strs(&["aram", "mayhem"]);
        // Feature or its auto step switched off.
        cfg.aram_settings.auto_card_execute = false;
        assert!(champ_job_block(&cfg, aram, ChampJob::CardPick).is_some());
        cfg.aram_settings.auto_bench_swap = false;
        assert!(champ_job_block(&cfg, aram, ChampJob::BenchSwap).is_some());
        // Master switch.
        cfg.aram_settings.auto_bench_swap = true;
        cfg.master_enabled = false;
        assert_eq!(champ_job_block(&cfg, aram, ChampJob::BenchSwap), Some("自動化總開關已關閉"));
        // Never outside ARAM / Mayhem.
        cfg.master_enabled = true;
        cfg.mode_scope = strs(&["aram", "mayhem", "normal"]);
        assert!(champ_job_block(&cfg, Some(480), ChampJob::BenchSwap).is_some());
    }

    #[test]
    fn ff_reminder_follows_switch_and_modes() {
        let mut cfg = AppConfig { ff_reminder: true, ..AppConfig::default() };
        let aram = QueueInfo { id: Some(450), is_ranked: false };
        assert!(ff_reminder_allowed(&cfg, aram));
        cfg.mode_scope = strs(&["mayhem"]);
        assert!(!ff_reminder_allowed(&cfg, aram));
        cfg.mode_scope = strs(&["aram"]);
        cfg.ff_reminder = false;
        assert!(!ff_reminder_allowed(&cfg, aram));
        cfg.ff_reminder = true;
        cfg.master_enabled = false;
        assert!(!ff_reminder_allowed(&cfg, aram));
        cfg.master_enabled = true;
        assert!(!ff_reminder_allowed(&cfg, QueueInfo { id: Some(480), is_ranked: false }));
    }

    #[test]
    fn migrate_empty_legacy_accept_modes_means_aram_mayhem() {
        let cfg = load(serde_json::json!({ "accept_modes": [] }));
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem"]));
        assert!(cfg.feature_mode_overrides.is_empty());
    }

    #[test]
    fn migration_skips_files_that_have_mode_scope() {
        let cfg = load(serde_json::json!({
            "accept_modes": ["其他"],
            "mode_scope": ["normal"],
            "mode_model": MODE_MODEL,
        }));
        assert_eq!(cfg.mode_scope, strs(&["normal"]));
        assert!(cfg.feature_mode_overrides.is_empty());
        assert!(feature_allows(&cfg, Feature::AutoAccept, QueueKind::Normal));
        assert!(!feature_allows(&cfg, Feature::AutoAccept, QueueKind::Arena));
        assert_eq!(cfg.accept_modes, strs(&["normal"]));
    }
}
