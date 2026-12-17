//! Pre-release update channel.
//!
//! The stable channel stays on the plugin's own `check()` and the
//! `releases/latest/download/latest.json` endpoint in `tauri.conf.json`, which
//! GitHub never points at a pre-release. When the user opts into pre-releases,
//! `check_prerelease_update` lists the GitHub releases, picks the newest
//! published one (draft skipped, pre-release allowed) that ships a
//! `latest.json`, and runs the same signed updater against that manifest. The
//! returned metadata has the plugin's shape, so the frontend wraps it in the
//! plugin's `Update` class and downloads/installs it the usual way.

use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{Manager, Webview};
use tauri_plugin_updater::UpdaterExt;

const RELEASES_API: &str = "https://api.github.com/repos/Ch1nYu/arampilot/releases?per_page=20";
const MANIFEST_ASSET: &str = "latest.json";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Deserialize)]
pub struct GhAsset {
    pub name: String,
    pub browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GhRelease {
    pub tag_name: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub assets: Vec<GhAsset>,
}

/// Parse a release tag (`v0.7.1-rc.1` or `0.7.1-rc.1`) as semver.
pub fn tag_version(tag: &str) -> Option<semver::Version> {
    let trimmed = tag.trim();
    let bare = trimmed.strip_prefix('v').or_else(|| trimmed.strip_prefix('V')).unwrap_or(trimmed);
    semver::Version::parse(bare).ok()
}

/// True when the version string carries a semver pre-release part (`-rc.1`, `-beta`).
pub fn is_prerelease_version(version: &str) -> bool {
    tag_version(version).is_some_and(|v| !v.pre.is_empty())
}

/// The newest published release that ships an updater manifest. Drafts and
/// tags that are not semver are skipped; "newest" is by version, not by date,
/// so a late hotfix on an older line never shadows a newer pre-release.
pub fn pick_release(releases: &[GhRelease]) -> Option<&GhRelease> {
    releases
        .iter()
        .filter(|r| !r.draft)
        .filter(|r| r.assets.iter().any(|a| a.name == MANIFEST_ASSET))
        .filter_map(|r| tag_version(&r.tag_name).map(|v| (v, r)))
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, r)| r)
}

fn manifest_url(release: &GhRelease) -> Option<&str> {
    release
        .assets
        .iter()
        .find(|a| a.name == MANIFEST_ASSET)
        .map(|a| a.browser_download_url.as_str())
}

/// Same fields as the updater plugin's own `check` result (the JS `Update`
/// constructor reads them), plus whether the offered release is a pre-release.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrereleaseUpdate {
    rid: tauri::ResourceId,
    current_version: String,
    version: String,
    date: Option<String>,
    body: Option<String>,
    raw_json: serde_json::Value,
    prerelease: bool,
}

async fn fetch_releases() -> Result<Vec<GhRelease>, String> {
    let client = reqwest::Client::builder()
        .user_agent(concat!("ARAMPilot/", env!("CARGO_PKG_VERSION")))
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(RELEASES_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("GitHub releases API returned {status}"));
    }
    resp.json::<Vec<GhRelease>>().await.map_err(|e| e.to_string())
}

/// Check the newest release including pre-releases. `None` = already up to date
/// (or nothing newer has an updater manifest).
#[tauri::command]
pub async fn check_prerelease_update(webview: Webview) -> Result<Option<PrereleaseUpdate>, String> {
    let releases = fetch_releases().await?;
    let Some(release) = pick_release(&releases) else {
        return Ok(None);
    };
    let Some(url) = manifest_url(release) else {
        return Ok(None);
    };
    let url = tauri::Url::parse(url).map_err(|e| e.to_string())?;
    let updater = webview
        .updater_builder()
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let prerelease = release.prerelease || is_prerelease_version(&update.version);
    let date = update
        .raw_json
        .get("pub_date")
        .and_then(|d| d.as_str())
        .map(str::to_string);
    Ok(Some(PrereleaseUpdate {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        date,
        body: update.body.clone(),
        raw_json: update.raw_json.clone(),
        prerelease,
        rid: webview.resources_table().add(update),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, draft: bool, prerelease: bool, with_manifest: bool) -> GhRelease {
        let assets = if with_manifest {
            vec![GhAsset {
                name: MANIFEST_ASSET.into(),
                browser_download_url: format!(
                    "https://github.com/Ch1nYu/arampilot/releases/download/{tag}/latest.json"
                ),
            }]
        } else {
            vec![GhAsset {
                name: "ARAMPilot_setup.exe".into(),
                browser_download_url: "https://example.invalid/setup.exe".into(),
            }]
        };
        GhRelease { tag_name: tag.into(), draft, prerelease, assets }
    }

    #[test]
    fn tag_version_accepts_v_prefix_and_rejects_junk() {
        assert_eq!(tag_version("v0.7.1-rc.1").unwrap().to_string(), "0.7.1-rc.1");
        assert_eq!(tag_version("0.7.0").unwrap().to_string(), "0.7.0");
        assert!(tag_version("nightly").is_none());
        assert!(tag_version("").is_none());
    }

    #[test]
    fn detects_prerelease_versions() {
        assert!(is_prerelease_version("0.7.1-rc.1"));
        assert!(is_prerelease_version("v0.8.0-beta"));
        assert!(!is_prerelease_version("0.7.0"));
        assert!(!is_prerelease_version("v1.0.0"));
        assert!(!is_prerelease_version("not-a-version"));
    }

    #[test]
    fn picks_newest_prerelease_over_older_stable() {
        let releases = vec![
            release("v0.7.1-rc.1", false, true, true),
            release("v0.7.0", false, false, true),
        ];
        assert_eq!(pick_release(&releases).unwrap().tag_name, "v0.7.1-rc.1");
    }

    #[test]
    fn stable_wins_over_its_own_release_candidate() {
        // The list is newest-first by date, but the final release outranks its rc.
        let releases = vec![
            release("v0.7.1-rc.2", false, true, true),
            release("v0.7.1", false, false, true),
        ];
        assert_eq!(pick_release(&releases).unwrap().tag_name, "v0.7.1");
    }

    #[test]
    fn skips_drafts_and_releases_without_a_manifest() {
        let releases = vec![
            release("v0.9.0", true, false, true),
            release("v0.8.0-rc.1", false, true, false),
            release("v0.7.1-rc.1", false, true, true),
        ];
        assert_eq!(pick_release(&releases).unwrap().tag_name, "v0.7.1-rc.1");
        assert_eq!(
            manifest_url(pick_release(&releases).unwrap()).unwrap(),
            "https://github.com/Ch1nYu/arampilot/releases/download/v0.7.1-rc.1/latest.json"
        );
    }

    #[test]
    fn nothing_to_pick() {
        assert!(pick_release(&[]).is_none());
        assert!(pick_release(&[release("v1.0.0", true, false, true)]).is_none());
        assert!(pick_release(&[release("latest-build", false, true, true)]).is_none());
    }

    #[test]
    fn parses_the_github_api_shape() {
        let json = r#"[{"tag_name":"v0.7.1-rc.1","draft":false,"prerelease":true,
            "name":"ARAMPilot 0.7.1-rc.1","assets":[{"name":"latest.json",
            "browser_download_url":"https://github.com/Ch1nYu/arampilot/releases/download/v0.7.1-rc.1/latest.json",
            "size":1234}]}]"#;
        let releases: Vec<GhRelease> = serde_json::from_str(json).unwrap();
        let picked = pick_release(&releases).unwrap();
        assert!(picked.prerelease);
        assert_eq!(picked.tag_name, "v0.7.1-rc.1");
    }
}
