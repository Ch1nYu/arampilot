//! Per-save version history for ranking saves (排序存檔 → 版本紀錄).
//!
//! Each save keeps its own newest-first list in
//! `<data dir>/ranking-versions/<safe save id>.json`, at most
//! [`MAX_VERSIONS_PER_SAVE`] entries. This is separate from the whole-config
//! `backups/` folder on purpose: restoring a version only loads that save's
//! ranking into the working ranking (the frontend then autosaves as usual), it
//! never replaces the config file.

use crate::config::{is_backup_stamp, safe_file_stem, write_atomic, ChampionProfileItem};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Versions kept per save; the oldest fall off.
pub const MAX_VERSIONS_PER_SAVE: usize = 20;
/// Longest accepted save id (ids are `rs-<base36>-<4>`; anything longer is not ours).
const MAX_SAVE_ID: usize = 64;
const DIR_NAME: &str = "ranking-versions";
/// `reason` / `note` are short labels; cut anything longer.
const MAX_LABEL: usize = 60;

/// One stored version: when, why, and the save's ranking at that moment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RankingVersion {
    /// Unique within the save: the stamp, plus `-n` when the stamp repeats.
    pub id: String,
    /// `YYYYMMDD-HHMMSS`, local time from the frontend.
    pub stamp: String,
    /// Machine label: `open`, `switch`, `restore`, `mastery-seed`, `reset`, `migrate`.
    pub reason: String,
    /// Extra text for the label, e.g. the save switched to.
    #[serde(default)]
    pub note: String,
    pub items: Vec<ChampionProfileItem>,
}

/// List row without the items.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RankingVersionMeta {
    pub id: String,
    pub stamp: String,
    pub reason: String,
    pub note: String,
    pub champions: usize,
}

/// Serializes every read-modify-write of the version files.
fn lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn versions_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(DIR_NAME)
}

/// File for one save, or an error for an id that cannot be ours.
fn versions_file(data_dir: &Path, save_id: &str) -> Result<PathBuf, String> {
    let id = save_id.trim();
    if id.is_empty() || id.len() > MAX_SAVE_ID {
        return Err(format!("無效的存檔 id：{save_id}"));
    }
    Ok(versions_dir(data_dir).join(format!("{}.json", safe_file_stem(id))))
}

fn cut(s: &str) -> String {
    s.trim().chars().take(MAX_LABEL).collect()
}

/// What makes two rankings the same: order, tier, flag and the weights per champion.
/// The name and the remembered secondary spell are not part of a ranking.
fn same_ranking(a: &[ChampionProfileItem], b: &[ChampionProfileItem]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(x, y)| {
            x.id == y.id && x.tier == y.tier && x.flag == y.flag && x.elo == y.elo && x.matches == y.matches
        })
}

fn read_list(path: &Path) -> Vec<RankingVersion> {
    // A missing or unreadable file is an empty history; the next push rewrites it.
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<RankingVersion>>(&raw).ok())
        .unwrap_or_default()
}

fn write_list(path: &Path, list: &[RankingVersion]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("無法建立版本紀錄資料夾：{e}"))?;
    }
    let json = serde_json::to_string(list).map_err(|e| e.to_string())?;
    write_atomic(path, &json)
}

/// Add a version at the front. Returns `Ok(false)` without writing when the
/// ranking equals the newest stored version (e.g. an app launch with no edits
/// since the last snapshot).
pub fn push_version(
    data_dir: &Path,
    save_id: &str,
    stamp: &str,
    reason: &str,
    note: &str,
    items: Vec<ChampionProfileItem>,
) -> Result<bool, String> {
    if !is_backup_stamp(stamp) {
        return Err(format!("無效的時間戳：{stamp}"));
    }
    let path = versions_file(data_dir, save_id)?;
    let _guard = lock();
    let mut list = read_list(&path);
    if list.first().is_some_and(|newest| same_ranking(&newest.items, &items)) {
        return Ok(false);
    }
    let mut id = stamp.to_string();
    let mut n = 1;
    while list.iter().any(|v| v.id == id) {
        n += 1;
        id = format!("{stamp}-{n}");
    }
    list.insert(
        0,
        RankingVersion { id, stamp: stamp.to_string(), reason: cut(reason), note: cut(note), items },
    );
    list.truncate(MAX_VERSIONS_PER_SAVE);
    write_list(&path, &list)?;
    Ok(true)
}

/// Newest-first rows for the history sheet.
pub fn list_versions(data_dir: &Path, save_id: &str) -> Result<Vec<RankingVersionMeta>, String> {
    let path = versions_file(data_dir, save_id)?;
    let _guard = lock();
    Ok(read_list(&path)
        .into_iter()
        .map(|v| RankingVersionMeta {
            champions: v.items.iter().filter(|i| i.tier != "未分類").count(),
            id: v.id,
            stamp: v.stamp,
            reason: v.reason,
            note: v.note,
        })
        .collect())
}

/// The ranking stored in one version.
pub fn read_version(data_dir: &Path, save_id: &str, version_id: &str) -> Result<Vec<ChampionProfileItem>, String> {
    let path = versions_file(data_dir, save_id)?;
    let _guard = lock();
    read_list(&path)
        .into_iter()
        .find(|v| v.id == version_id)
        .map(|v| v.items)
        .ok_or_else(|| "找不到這個版本".to_string())
}

/// Drop a deleted save's history.
pub fn delete_versions(data_dir: &Path, save_id: &str) -> Result<(), String> {
    let path = versions_file(data_dir, save_id)?;
    let _guard = lock();
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("無法刪除版本紀錄：{e}")),
    }
}

/// Remove history files of saves that no longer exist (deleted elsewhere, or
/// replaced by an import / restored backup). Returns how many were removed.
pub fn prune_orphans(data_dir: &Path, live_ids: &[String]) -> usize {
    let keep: Vec<String> = live_ids.iter().map(|id| format!("{}.json", safe_file_stem(id.trim()))).collect();
    let _guard = lock();
    let Ok(entries) = fs::read_dir(versions_dir(data_dir)) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".json") && !keep.contains(&name) && fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "arampilot-versions-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn item(id: i32, tier: &str, elo: Option<f64>, matches: Option<u32>) -> ChampionProfileItem {
        ChampionProfileItem {
            id,
            name: format!("c{id}"),
            tier: tier.to_string(),
            flag: String::new(),
            elo,
            matches,
            secondary_spell: None,
        }
    }

    #[test]
    fn test_push_keeps_newest_first_and_skips_an_unchanged_ranking() {
        let dir = temp_dir("push");
        let a = vec![item(1, "本命", Some(1600.0), Some(3)), item(2, "愛角", None, None)];
        assert!(push_version(&dir, "rs-a", "20261221-100000", "open", "", a.clone()).unwrap());
        // Same ranking again (only a name changed): nothing new is written.
        let mut renamed = a.clone();
        renamed[0].name = "別名".into();
        assert!(!push_version(&dir, "rs-a", "20261221-110000", "open", "", renamed).unwrap());
        let b = vec![item(2, "本命", None, None), item(1, "本命", Some(1600.0), Some(3))];
        assert!(push_version(&dir, "rs-a", "20261221-120000", "switch", "雙人排", b.clone()).unwrap());

        let list = list_versions(&dir, "rs-a").unwrap();
        assert_eq!(list.iter().map(|v| v.stamp.as_str()).collect::<Vec<_>>(), ["20261221-120000", "20261221-100000"]);
        assert_eq!(list[0].note, "雙人排");
        assert_eq!(list[0].champions, 2);
        // Weights survive the round trip (AGENTS.md: elo / matches are never dropped).
        assert_eq!(read_version(&dir, "rs-a", &list[1].id).unwrap(), a);
        assert_eq!(read_version(&dir, "rs-a", &list[0].id).unwrap(), b);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn test_weights_alone_make_a_new_version() {
        let dir = temp_dir("weights");
        push_version(&dir, "rs-a", "20261221-100000", "open", "", vec![item(1, "本命", Some(1500.0), None)]).unwrap();
        assert!(push_version(&dir, "rs-a", "20261221-100001", "open", "", vec![item(1, "本命", Some(1510.0), None)]).unwrap());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn test_keeps_twenty_per_save_and_gives_repeated_stamps_unique_ids() {
        let dir = temp_dir("cap");
        for i in 0..25 {
            let items = vec![item(1, if i % 2 == 0 { "本命" } else { "愛角" }, Some(f64::from(i)), None)];
            push_version(&dir, "rs-a", "20261221-100000", "open", "", items).unwrap();
        }
        let list = list_versions(&dir, "rs-a").unwrap();
        assert_eq!(list.len(), MAX_VERSIONS_PER_SAVE);
        let mut ids: Vec<_> = list.iter().map(|v| v.id.clone()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), MAX_VERSIONS_PER_SAVE);
        // The newest push is first.
        assert_eq!(read_version(&dir, "rs-a", &list[0].id).unwrap()[0].elo, Some(24.0));
        // Another save has its own list.
        assert!(list_versions(&dir, "rs-b").unwrap().is_empty());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn test_rejects_bad_ids_and_stamps_and_keeps_files_inside_the_folder() {
        let dir = temp_dir("bad");
        assert!(push_version(&dir, "", "20261221-100000", "open", "", vec![]).is_err());
        assert!(push_version(&dir, &"x".repeat(65), "20261221-100000", "open", "", vec![]).is_err());
        assert!(push_version(&dir, "rs-a", "../../etc", "open", "", vec![]).is_err());
        push_version(&dir, "../evil", "20261221-100000", "open", "", vec![item(1, "本命", None, None)]).unwrap();
        let names: Vec<_> = fs::read_dir(versions_dir(&dir)).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from("---evil.json")]);
        assert!(read_version(&dir, "rs-a", "nope").is_err());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn test_delete_and_prune_orphans() {
        let dir = temp_dir("prune");
        for id in ["rs-a", "rs-b", "rs-c"] {
            push_version(&dir, id, "20261221-100000", "open", "", vec![item(1, "本命", None, None)]).unwrap();
        }
        delete_versions(&dir, "rs-a").unwrap();
        delete_versions(&dir, "rs-a").unwrap();
        assert!(list_versions(&dir, "rs-a").unwrap().is_empty());
        assert_eq!(prune_orphans(&dir, &["rs-b".to_string()]), 1);
        assert_eq!(list_versions(&dir, "rs-b").unwrap().len(), 1);
        assert!(list_versions(&dir, "rs-c").unwrap().is_empty());
        assert_eq!(prune_orphans(&temp_dir("none"), &[]), 0);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn test_unreadable_file_reads_as_empty_and_is_rewritten() {
        let dir = temp_dir("corrupt");
        let path = versions_file(&dir, "rs-a").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "not json").unwrap();
        assert!(list_versions(&dir, "rs-a").unwrap().is_empty());
        assert!(push_version(&dir, "rs-a", "20261221-100000", "open", "", vec![item(1, "本命", None, None)]).unwrap());
        assert_eq!(list_versions(&dir, "rs-a").unwrap().len(), 1);
        fs::remove_dir_all(&dir).ok();
    }

    // ---- rc.3 audit repros (expected to fail until fixed) ----

    /// Copy of the startup gate around `prune_orphans` in `run()` (lib.rs).
    fn audit_startup(dir: &Path) -> crate::config::AppConfig {
        let (cfg, load_failed) = crate::config::ConfigManager::at(dir.to_path_buf()).load_checked();
        if !load_failed {
            let live: Vec<String> = cfg.ranking_saves.iter().map(|s| s.id.clone()).collect();
            if !live.is_empty() {
                prune_orphans(dir, &live);
            }
        }
        cfg
    }

    /// Import a friend's settings, restart, change your mind and restore the backup the
    /// app made before the import: the save is back but its versions are gone.
    #[test]
    fn audit_rc3_version_history_survives_an_undone_import() {
        use crate::config::{read_config_backup, write_config_backup, AppConfig, ConfigManager, RankingSave};
        let dir = temp_dir("audit-import");
        let config = |id: &str| AppConfig {
            ranking_saves: vec![RankingSave { id: id.into(), name: "存檔 1".into(), items: vec![] }],
            active_ranking_save: id.into(),
            ..AppConfig::default()
        };
        let mgr = ConfigManager::at(dir.clone());
        assert!(mgr.save(&config("rs-mine")).is_ok());
        for i in 0..5 {
            let items = vec![item(1, "本命", Some(f64::from(i)), None)];
            push_version(&dir, "rs-mine", &format!("20261221-10000{i}"), "open", "", items).unwrap();
        }
        // configTransfer.ts: back up, then save the imported config.
        let mine = fs::read_to_string(dir.join("config.json")).unwrap();
        let backup = write_config_backup(&dir, "config", "20261221-110000", "import", &mine).unwrap();
        assert!(mgr.save(&config("rs-friend")).is_ok());
        audit_startup(&dir);
        let restored = read_config_backup(&dir, backup.file_name().unwrap().to_str().unwrap()).unwrap();
        assert!(mgr.save(&restored).is_ok());
        let cfg = audit_startup(&dir);
        assert_eq!(cfg.ranking_saves[0].id, "rs-mine", "the save itself is back");
        let left = list_versions(&dir, "rs-mine").unwrap().len();
        fs::remove_dir_all(&dir).ok();
        assert_eq!(left, 5, "the restored save lost its versions");
    }

    /// config.json turns out corrupt -> defaults are written -> the page saves one
    /// brand-new save -> the next start prunes the history of every real save.
    #[test]
    fn audit_rc3_version_history_survives_a_corrupt_config() {
        use crate::config::{ConfigManager, RankingSave};
        let dir = temp_dir("audit-corrupt");
        let ranking = vec![item(1, "本命", Some(1600.0), Some(3))];
        push_version(&dir, "rs-main", "20261221-100000", "open", "", ranking).unwrap();
        fs::write(dir.join("config.json"), "{ \"ranking_saves\": [ {\"id\": \"rs-ma").unwrap();

        let mut cfg = audit_startup(&dir); // launch 1: file moved aside, defaults written
        assert_eq!(list_versions(&dir, "rs-main").unwrap().len(), 1, "launch 1 keeps it");
        // The page always creates a first save and writes it (roster seeding in main.ts).
        cfg.ranking_saves = vec![RankingSave { id: "rs-new".into(), name: "存檔 1".into(), items: vec![] }];
        cfg.active_ranking_save = "rs-new".into();
        assert!(ConfigManager::at(dir.clone()).save(&cfg).is_ok());

        audit_startup(&dir); // launch 2
        let left = list_versions(&dir, "rs-main").unwrap().len();
        fs::remove_dir_all(&dir).ok();
        assert_eq!(left, 1, "launch 2 deleted the version history of the user's real save");
    }

    /// Something (antivirus, a sync tool) holds the file for a moment while a version is pushed.
    #[cfg(target_os = "windows")]
    #[test]
    fn audit_rc3_a_brief_file_lock_does_not_wipe_the_history() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("audit-lock");
        for i in 0..10 {
            let items = vec![item(1, "本命", Some(f64::from(i)), None)];
            push_version(&dir, "rs-a", &format!("20261221-1000{i:02}"), "open", "", items).unwrap();
        }
        let path = versions_file(&dir, "rs-a").unwrap();
        let held = fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(60));
            drop(held);
        });
        let pushed = push_version(&dir, "rs-a", "20261221-110000", "switch", "", vec![item(2, "愛角", None, None)]);
        release.join().unwrap();
        let left = list_versions(&dir, "rs-a").unwrap().len();
        fs::remove_dir_all(&dir).ok();
        assert!(left >= 10, "push returned {pushed:?} and left {left} of the 10 older versions + 1");
    }
}
