//! Queue categories and the single per-feature mode gate.
//!
//! `queue_kind` is the only place that maps a queue id to a category; the UI
//! only shows the ids. `feature_allows` is the only place that decides whether
//! an automation may run in a category, and ranked / custom are always off.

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
    Ranked,
    Custom,
}

impl QueueKind {
    /// Id stored in `accept_modes`; ranked and custom are never stored.
    pub fn id(self) -> &'static str {
        match self {
            QueueKind::Aram => "aram",
            QueueKind::Mayhem => "mayhem",
            QueueKind::Normal => "normal",
            QueueKind::Arena => "arena",
            QueueKind::Other => "other",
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
            QueueKind::Ranked => "積分（不自動）",
            QueueKind::Custom => "自訂／練習",
        }
    }
}

/// Categories a player can pick for auto accept, in display order.
pub const SELECTABLE_KINDS: [QueueKind; 5] = [
    QueueKind::Aram,
    QueueKind::Mayhem,
    QueueKind::Normal,
    QueueKind::Arena,
    QueueKind::Other,
];

/// Map a queue to its category. Unknown queues are `Other`, never `Normal`.
pub fn queue_kind(queue_id: Option<i32>, is_ranked: bool) -> QueueKind {
    if is_ranked {
        return QueueKind::Ranked;
    }
    let Some(id) = queue_id else {
        return QueueKind::Other;
    };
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
    FfReminder,
}

/// `feature_mode_overrides` keys, one per row that has its own mode chips.
pub const OVERRIDE_AUTO_ACCEPT: &str = "auto_accept";
pub const OVERRIDE_MINIMIZE: &str = "minimize_client";
pub const OVERRIDE_HONOR: &str = "auto_honor_party";
pub const OVERRIDE_PLAY_AGAIN: &str = "auto_play_again";
pub const OVERRIDE_START_QUEUE: &str = "auto_start_queue";

const ALL_FIVE: &[QueueKind] = &SELECTABLE_KINDS;
const ARAM_MAYHEM: &[QueueKind] = &[QueueKind::Aram, QueueKind::Mayhem];
const NO_OTHER: &[QueueKind] = &[QueueKind::Aram, QueueKind::Mayhem, QueueKind::Normal, QueueKind::Arena];

/// Categories an override row can pick; unknown keys support nothing.
pub fn override_supported(key: &str) -> &'static [QueueKind] {
    match key {
        OVERRIDE_AUTO_ACCEPT | OVERRIDE_MINIMIZE | OVERRIDE_PLAY_AGAIN => ALL_FIVE,
        OVERRIDE_HONOR | OVERRIDE_START_QUEUE => NO_OTHER,
        _ => &[],
    }
}

impl Feature {
    /// Categories this feature can ever run in.
    pub fn supported(self) -> &'static [QueueKind] {
        match self {
            Feature::AutoAccept | Feature::AcceptMinimize | Feature::AutoPlayAgain => ALL_FIVE,
            Feature::AutoHonorParty | Feature::AutoStartQueue => NO_OTHER,
            // Players pick or ban by hand in normal / arena; champ select
            // automation and the surrender reminder stay ARAM / Mayhem.
            Feature::ChampSelectMinimize | Feature::FfReminder => ARAM_MAYHEM,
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

/// Whether `feature` may run in `kind`. Ranked and custom are always off.
/// On/off switches are checked by the callers.
pub fn feature_allows(cfg: &AppConfig, feature: Feature, kind: QueueKind) -> bool {
    if matches!(kind, QueueKind::Ranked | QueueKind::Custom) || !feature.supported().contains(&kind) {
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
        Feature::FfReminder => true,
    }
}

/// Category ids in display order, deduped; anything else (ranked, custom,
/// legacy names) is dropped.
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
/// Ranked / custom are dropped, and an empty result means aram + mayhem
/// (the old "empty = ARAM and Mayhem" rule).
pub fn normalize_accept_modes<S: AsRef<str>>(raw: &[S]) -> Vec<String> {
    let has_new = raw.iter().any(|m| {
        let m = m.as_ref();
        SELECTABLE_KINDS.iter().any(|k| k.id() == m) || m == "ranked" || m == "custom"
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
                    QueueKind::Ranked | QueueKind::Custom => false,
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
            (None, false, QueueKind::Other),
            // isRanked wins over the id table.
            (Some(480), true, QueueKind::Ranked),
            (Some(450), true, QueueKind::Ranked),
            (None, true, QueueKind::Ranked),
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
        assert_eq!(normalize_accept_modes(&["ranked", "custom"]), strs(&["aram", "mayhem"]));
    }

    #[test]
    fn accept_modes_new_ids_win_and_drop_ranked_custom() {
        assert_eq!(
            normalize_accept_modes(&["other", "normal", "ranked", "custom", "ARAM", "其他"]),
            strs(&["normal", "other"])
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

    const ALL_KINDS: [QueueKind; 7] = [
        QueueKind::Aram,
        QueueKind::Mayhem,
        QueueKind::Normal,
        QueueKind::Arena,
        QueueKind::Other,
        QueueKind::Ranked,
        QueueKind::Custom,
    ];
    const FEATURES: [Feature; 7] = [
        Feature::AutoAccept,
        Feature::AcceptMinimize,
        Feature::ChampSelectMinimize,
        Feature::AutoHonorParty,
        Feature::AutoPlayAgain,
        Feature::AutoStartQueue,
        Feature::FfReminder,
    ];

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
                    (_, Ranked | Custom) => false,
                    (Feature::AutoAccept | Feature::AcceptMinimize | Feature::AutoPlayAgain, _) => true,
                    (Feature::AutoHonorParty | Feature::AutoStartQueue, Other) => false,
                    (Feature::AutoHonorParty | Feature::AutoStartQueue, _) => true,
                    (Feature::ChampSelectMinimize | Feature::FfReminder, Aram | Mayhem) => true,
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
    fn ranked_is_off_even_when_hand_edited_in() {
        let cfg = cfg_with(
            &["aram", "ranked", "custom"],
            &[("auto_accept", &["ranked"]), ("auto_play_again", &["custom"])],
        );
        for feature in FEATURES {
            assert!(!feature_allows(&cfg, feature, queue_kind(Some(420), false)), "{feature:?}");
            assert!(!feature_allows(&cfg, feature, queue_kind(Some(450), true)), "{feature:?}");
            assert!(!feature_allows(&cfg, feature, queue_kind(Some(3140), false)), "{feature:?}");
        }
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
            &["mayhem", "ranked", "aram", "aram"],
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
    fn migrate_legacy_other_into_auto_accept_override_only() {
        let cfg = load(serde_json::json!({ "accept_modes": ["ARAM", "Mayhem", "其他"] }));
        assert_eq!(cfg.mode_scope, strs(&["aram", "mayhem"]));
        assert_eq!(
            cfg.feature_mode_overrides,
            [("auto_accept".to_string(), strs(&["aram", "mayhem", "normal", "arena", "other"]))]
                .into_iter()
                .collect()
        );
        let normal = queue_kind(Some(480), false);
        assert!(feature_allows(&cfg, Feature::AutoAccept, normal));
        assert!(feature_allows(&cfg, Feature::AcceptMinimize, normal));
        // Post-game and queue features keep their old ARAM / Mayhem range.
        for feature in [Feature::AutoHonorParty, Feature::AutoPlayAgain, Feature::AutoStartQueue, Feature::ChampSelectMinimize] {
            assert!(!feature_allows(&cfg, feature, normal), "{feature:?}");
            assert!(feature_allows(&cfg, feature, QueueKind::Aram), "{feature:?}");
        }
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
        }));
        assert_eq!(cfg.mode_scope, strs(&["normal"]));
        assert!(cfg.feature_mode_overrides.is_empty());
        assert!(feature_allows(&cfg, Feature::AutoAccept, QueueKind::Normal));
        assert!(!feature_allows(&cfg, Feature::AutoAccept, QueueKind::Arena));
        assert_eq!(cfg.accept_modes, strs(&["normal"]));
    }
}
