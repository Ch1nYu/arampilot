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
    AutoQueue,
    HonorParty,
    /// Skip the stats screen / close the pre-end-of-game screens.
    PlayAgain,
    FfReminder,
}

/// Whether `feature` may run in `kind`. Ranked and custom are always off.
/// On/off switches are checked by the callers.
pub fn feature_allows(cfg: &AppConfig, feature: Feature, kind: QueueKind) -> bool {
    match kind {
        QueueKind::Ranked | QueueKind::Custom => false,
        _ => match feature {
            Feature::AutoAccept | Feature::AcceptMinimize => {
                normalize_accept_modes(&cfg.accept_modes)
                    .iter()
                    .any(|m| m == kind.id())
            }
            Feature::ChampSelectMinimize
            | Feature::AutoQueue
            | Feature::HonorParty
            | Feature::PlayAgain
            | Feature::FfReminder => matches!(kind, QueueKind::Aram | QueueKind::Mayhem),
        },
    }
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

    #[test]
    fn feature_matrix() {
        let all = [
            QueueKind::Aram,
            QueueKind::Mayhem,
            QueueKind::Normal,
            QueueKind::Arena,
            QueueKind::Other,
            QueueKind::Ranked,
            QueueKind::Custom,
        ];
        let features = [
            Feature::AutoAccept,
            Feature::AcceptMinimize,
            Feature::ChampSelectMinimize,
            Feature::AutoQueue,
            Feature::HonorParty,
            Feature::PlayAgain,
            Feature::FfReminder,
        ];
        let cfg = AppConfig {
            accept_modes: strs(&["aram", "mayhem", "normal", "arena", "other"]),
            ..AppConfig::default()
        };
        for feature in features {
            for kind in all {
                let want = match (feature, kind) {
                    (_, QueueKind::Ranked | QueueKind::Custom) => false,
                    (Feature::AutoAccept | Feature::AcceptMinimize, _) => true,
                    (_, QueueKind::Aram | QueueKind::Mayhem) => true,
                    _ => false,
                };
                assert_eq!(feature_allows(&cfg, feature, kind), want, "{feature:?} × {kind:?}");
            }
        }
        // 420 is ranked: every feature is off even with every mode selected.
        for feature in features {
            assert!(!feature_allows(&cfg, feature, queue_kind(Some(420), false)));
            assert!(!feature_allows(&cfg, feature, queue_kind(Some(440), false)));
        }
    }

    #[test]
    fn auto_accept_follows_selected_modes() {
        let cfg = AppConfig {
            accept_modes: strs(&["ARAM", "Mayhem"]),
            ..AppConfig::default()
        };
        assert!(feature_allows(&cfg, Feature::AutoAccept, QueueKind::Aram));
        assert!(!feature_allows(&cfg, Feature::AutoAccept, queue_kind(Some(480), false)));
        let cfg = AppConfig {
            accept_modes: strs(&["normal"]),
            ..AppConfig::default()
        };
        assert!(feature_allows(&cfg, Feature::AutoAccept, queue_kind(Some(480), false)));
        assert!(!feature_allows(&cfg, Feature::AutoAccept, QueueKind::Aram));
        assert!(!feature_allows(&cfg, Feature::AutoAccept, QueueKind::Arena));
    }
}
