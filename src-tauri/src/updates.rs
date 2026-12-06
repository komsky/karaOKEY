//! Update notifications: look at the rolling "nightly" GitHub prerelease, download its Windows
//! installer with progress events, then launch it and exit. See COMMANDS.md.
//!
//! Safety: only installer URLs under `https://github.com/komsky/karaOKEY/releases/download/` are ever
//! downloaded, and `run_installer` only launches the file this process downloaded last.

use std::cmp::Ordering;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::paths::{err, Res};

pub const RELEASE_API: &str = "https://api.github.com/repos/komsky/karaOKEY/releases/tags/nightly";
pub const DOWNLOAD_PREFIX: &str = "https://github.com/komsky/karaOKEY/releases/download/";
const CACHE_TTL: Duration = Duration::from_secs(60 * 60);
/// Installers are ~10-200 MB; anything larger is not ours.
const MAX_INSTALLER_BYTES: u64 = 1024 * 1024 * 1024;

#[derive(Default)]
pub struct UpdateState {
    cache: Mutex<Option<(Instant, UpdateInfo)>>,
    last_download: Mutex<Option<PathBuf>>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub available: bool,
    pub version: String,
    pub current_version: String,
    pub notes: String,
    pub setup_url: String,
    pub size_bytes: u64,
    pub published_at: String,
}

#[derive(Deserialize)]
struct Release {
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    #[serde(default)]
    size: u64,
    browser_download_url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    received: u64,
    total: u64,
}

// ---------------------------------------------------------------- pure helpers (tested)

/// A parsed `major.minor.patch[-pre]` version. A pre-release sorts below its release.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub pre: Option<String>,
}

pub fn parse_version(s: &str) -> Option<Version> {
    let s = s.trim().trim_start_matches(['v', 'V']);
    let s = s.split('+').next()?; // build metadata is ignored
    let (core, pre) = match s.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p.to_string())),
        Some(_) => return None,
        None => (s, None),
    };
    let mut it = core.split('.');
    let mut num = || -> Option<u64> {
        let p = it.next()?;
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        p.parse().ok()
    };
    let (major, minor, patch) = (num()?, num()?, num()?);
    if it.next().is_some() {
        return None;
    }
    Some(Version { major, minor, patch, pre })
}

fn cmp_pre(a: &str, b: &str) -> Ordering {
    for (x, y) in a.split('.').zip(b.split('.')) {
        let o = match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(m), Ok(n)) => m.cmp(&n),
            (Ok(_), Err(_)) => Ordering::Less,
            (Err(_), Ok(_)) => Ordering::Greater,
            _ => x.cmp(y),
        };
        if o != Ordering::Equal {
            return o;
        }
    }
    a.split('.').count().cmp(&b.split('.').count())
}

pub fn compare_versions(a: &Version, b: &Version) -> Ordering {
    (a.major, a.minor, a.patch)
        .cmp(&(b.major, b.minor, b.patch))
        .then_with(|| match (&a.pre, &b.pre) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(x), Some(y)) => cmp_pre(x, y),
        })
}

/// `true` when `candidate` is strictly newer than `current` (unparsable -> false).
pub fn is_newer(candidate: &str, current: &str) -> bool {
    match (parse_version(candidate), parse_version(current)) {
        (Some(a), Some(b)) => compare_versions(&a, &b) == Ordering::Greater,
        _ => false,
    }
}

/// `KaraOKEY_0.1.9_x64-setup.exe` -> `0.1.9`.
pub fn version_from_asset(name: &str) -> Option<String> {
    let rest = name.strip_prefix("KaraOKEY_")?;
    let rest = rest.strip_suffix("-setup.exe")?;
    let (ver, arch) = rest.split_once('_')?;
    if arch.is_empty() || arch.contains('_') {
        return None;
    }
    parse_version(ver)?;
    Some(ver.to_string())
}

/// Strict allowlist: `https://github.com/komsky/karaOKEY/releases/download/<tag>/<file>.(exe|msi)`,
/// plain path segments only (no query, fragment, credentials, `..`, encoded characters or backslashes).
pub fn is_allowed_url(url: &str) -> bool {
    // GitHub owner/repo names are case-insensitive (the API may answer `karaokey` or `karaOKEY`).
    let n = DOWNLOAD_PREFIX.len();
    if url.len() <= n || !url.is_char_boundary(n) || !url[..n].eq_ignore_ascii_case(DOWNLOAD_PREFIX) {
        return false;
    }
    let rest = &url[n..];
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() != 2 {
        return false;
    }
    let seg_ok = |s: &str| {
        !s.is_empty() && s != "." && s != ".." && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    };
    if !parts.iter().all(|s| seg_ok(s)) {
        return false;
    }
    let file = parts[1].to_ascii_lowercase();
    file.ends_with(".exe") || file.ends_with(".msi")
}

/// File name of an allowed URL (its last segment).
fn file_name_of(url: &str) -> Option<&str> {
    if !is_allowed_url(url) {
        return None;
    }
    url.rsplit('/').next()
}

/// Turn the GitHub release JSON into an [`UpdateInfo`] for the running version.
pub fn parse_release(json: &str, current: &str) -> Res<UpdateInfo> {
    let rel: Release = serde_json::from_str(json).map_err(|e| format!("release JSON: {e}"))?;
    let asset = rel
        .assets
        .iter()
        .find(|a| version_from_asset(&a.name).is_some())
        .ok_or_else(|| "the nightly release has no Windows setup installer".to_string())?;
    let version = version_from_asset(&asset.name).unwrap_or_default();
    if !is_allowed_url(&asset.browser_download_url) {
        return Err(format!("unexpected download URL: {}", asset.browser_download_url));
    }
    Ok(UpdateInfo {
        available: is_newer(&version, current),
        version,
        current_version: current.to_string(),
        notes: rel.body.unwrap_or_default().replace("\r\n", "\n"),
        setup_url: asset.browser_download_url.clone(),
        size_bytes: asset.size,
        published_at: rel.published_at.unwrap_or_default(),
    })
}

fn current_version<R: Runtime>(app: &AppHandle<R>) -> String {
    app.package_info().version.to_string()
}

fn client(version: &str, timeout: Option<Duration>) -> Res<tauri_plugin_http::reqwest::Client> {
    let mut b = tauri_plugin_http::reqwest::Client::builder()
        .user_agent(format!("KaraOKEY/{version}"))
        .connect_timeout(Duration::from_secs(15));
    if let Some(t) = timeout {
        b = b.timeout(t);
    }
    b.build().map_err(err)
}

// ---------------------------------------------------------------- commands

/// Is a newer nightly out? Cached for an hour (`force` skips the cache). Rejects when offline.
#[tauri::command]
pub async fn check_update(app: AppHandle, state: tauri::State<'_, UpdateState>, force: Option<bool>) -> Res<UpdateInfo> {
    if !force.unwrap_or(false) {
        if let Some((at, info)) = state.cache.lock().map_err(err)?.as_ref() {
            if at.elapsed() < CACHE_TTL {
                return Ok(info.clone());
            }
        }
    }
    let current = current_version(&app);
    let resp = client(&current, Some(Duration::from_secs(20)))?
        .get(RELEASE_API)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(|e| format!("update check: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("update check: HTTP {}", resp.status()));
    }
    let text = resp.text().await.map_err(|e| format!("update check: {e}"))?;
    let info = parse_release(&text, &current)?;
    *state.cache.lock().map_err(err)? = Some((Instant::now(), info.clone()));
    Ok(info)
}

fn download_dir<R: Runtime>(app: &AppHandle<R>) -> Res<PathBuf> {
    if let Ok(d) = app.path().download_dir() {
        if std::fs::create_dir_all(&d).is_ok() {
            return Ok(d);
        }
    }
    let d = app.path().app_cache_dir().map_err(err)?.join("updates");
    std::fs::create_dir_all(&d).map_err(|e| format!("create {}: {e}", d.display()))?;
    Ok(d)
}

/// Download an installer (allowlisted URL only) into Downloads (fallback: app cache), emitting
/// `update-progress` `{ received, total }`. Returns the saved path.
#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: tauri::State<'_, UpdateState>,
    url: String,
    expected_size: Option<u64>,
) -> Res<String> {
    let name = file_name_of(&url).ok_or_else(|| "refusing to download from this address".to_string())?.to_string();
    let dir = download_dir(&app)?;
    let dest = dir.join(&name);
    let part = dir.join(format!("{name}.part"));
    let resp = client(&current_version(&app), None)?
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("download: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("download: HTTP {}", resp.status()));
    }
    let total = resp.content_length().or(expected_size).unwrap_or(0);
    if total > MAX_INSTALLER_BYTES {
        return Err("download: file is unexpectedly large".into());
    }
    let mut resp = resp;
    let mut file = std::fs::File::create(&part).map_err(|e| format!("create {}: {e}", part.display()))?;
    let mut received: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let result: Res<()> = async {
        while let Some(chunk) = resp.chunk().await.map_err(|e| format!("download: {e}"))? {
            received += chunk.len() as u64;
            if received > MAX_INSTALLER_BYTES {
                return Err("download: file is unexpectedly large".into());
            }
            file.write_all(&chunk).map_err(|e| format!("write {}: {e}", part.display()))?;
            if last_emit.elapsed() >= Duration::from_millis(150) {
                last_emit = Instant::now();
                let _ = app.emit("update-progress", Progress { received, total });
            }
        }
        file.flush().map_err(err)?;
        Ok(())
    }
    .await;
    drop(file);
    if let Err(e) = result {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    let size_ok = received > 0
        && (total == 0 || received == total)
        && expected_size.map_or(true, |s| s == 0 || s == received);
    if !size_ok {
        let _ = std::fs::remove_file(&part);
        return Err(format!(
            "download incomplete: got {received} bytes, expected {}",
            expected_size.filter(|s| *s > 0).unwrap_or(total)
        ));
    }
    let _ = std::fs::remove_file(&dest);
    std::fs::rename(&part, &dest).map_err(|e| format!("rename {}: {e}", dest.display()))?;
    let _ = app.emit("update-progress", Progress { received, total: received });
    *state.last_download.lock().map_err(err)? = Some(dest.clone());
    Ok(dest.to_string_lossy().into_owned())
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

/// Launch the installer `download_update` saved (interactive; `.msi` via msiexec), detached,
/// then quit so it can replace the app.
#[tauri::command]
pub fn run_installer(app: AppHandle, state: tauri::State<'_, UpdateState>, path: String) -> Res<()> {
    let p = PathBuf::from(&path);
    let last = state.last_download.lock().map_err(err)?.clone();
    if !last.as_deref().is_some_and(|l| same_file(l, &p)) {
        return Err("only a freshly downloaded installer can be started".into());
    }
    spawn_detached(&p)?;
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(400));
        handle.exit(0);
    });
    Ok(())
}

#[cfg(windows)]
fn spawn_detached(p: &Path) -> Res<()> {
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    let is_msi = p.extension().is_some_and(|e| e.eq_ignore_ascii_case("msi"));
    let mut cmd = if is_msi {
        let mut c = std::process::Command::new("msiexec");
        c.arg("/i").arg(p);
        c
    } else {
        std::process::Command::new(p)
    };
    cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("start installer: {e}"))
}

#[cfg(not(windows))]
fn spawn_detached(_p: &Path) -> Res<()> {
    Err("installers can only be started on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../fixtures/nightly-release.json");

    #[test]
    fn parses_versions() {
        assert_eq!(parse_version("0.1.8"), Some(Version { major: 0, minor: 1, patch: 8, pre: None }));
        assert_eq!(parse_version("v1.2.3").map(|v| v.patch), Some(3));
        assert_eq!(parse_version("1.2.3-beta.2").and_then(|v| v.pre), Some("beta.2".into()));
        assert_eq!(parse_version("1.2.3+build5").map(|v| v.minor), Some(2));
        for bad in ["", "1", "1.2", "1.2.3.4", "1.x.3", "1.2.3-", "a.b.c", " .1.2", "1..2"] {
            assert!(parse_version(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn compares_versions() {
        assert!(is_newer("0.1.9", "0.1.8"));
        assert!(is_newer("0.1.10", "0.1.9"));
        assert!(is_newer("0.2.0", "0.1.99"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(!is_newer("0.1.8", "0.1.8"));
        assert!(!is_newer("0.1.7", "0.1.8"));
        assert!(is_newer("0.1.9", "0.1.9-rc.1"));
        assert!(!is_newer("0.1.9-rc.1", "0.1.9"));
        assert!(is_newer("0.1.9-rc.2", "0.1.9-rc.1"));
        assert!(is_newer("0.1.9-rc.10", "0.1.9-rc.9"));
        assert!(!is_newer("garbage", "0.1.8"));
        assert!(!is_newer("0.1.9", "garbage"));
    }

    #[test]
    fn version_from_asset_names() {
        assert_eq!(version_from_asset("KaraOKEY_0.1.9_x64-setup.exe").as_deref(), Some("0.1.9"));
        assert_eq!(version_from_asset("KaraOKEY_1.10.0_arm64-setup.exe").as_deref(), Some("1.10.0"));
        assert_eq!(version_from_asset("KaraOKEY_0.1.9_x64_en-US.msi"), None);
        assert_eq!(version_from_asset("Other_0.1.9_x64-setup.exe"), None);
        assert_eq!(version_from_asset("KaraOKEY_latest_x64-setup.exe"), None);
        assert_eq!(version_from_asset("KaraOKEY_0.1.9-setup.exe"), None);
    }

    #[test]
    fn url_allowlist() {
        let ok = "https://github.com/komsky/karaOKEY/releases/download/nightly/KaraOKEY_0.1.9_x64-setup.exe";
        assert!(is_allowed_url(ok));
        assert!(is_allowed_url("https://github.com/komsky/karaOKEY/releases/download/nightly/KaraOKEY_0.1.9_x64_en-US.msi"));
        assert!(is_allowed_url("https://github.com/komsky/karaokey/releases/download/nightly/KaraOKEY_0.1.9_x64-setup.exe"));
        assert_eq!(file_name_of(ok), Some("KaraOKEY_0.1.9_x64-setup.exe"));
        for bad in [
            "http://github.com/komsky/karaOKEY/releases/download/nightly/KaraOKEY_0.1.9_x64-setup.exe",
            "https://github.com/evil/karaOKEY/releases/download/nightly/KaraOKEY_0.1.9_x64-setup.exe",
            "https://github.com.evil.com/komsky/karaOKEY/releases/download/nightly/x.exe",
            "https://evil.com/https://github.com/komsky/karaOKEY/releases/download/nightly/x.exe",
            "https://user@github.com/komsky/karaOKEY/releases/download/nightly/x.exe",
            "https://github.com/komsky/karaOKEY/releases/download/nightly/../../../evil/x.exe",
            "https://github.com/komsky/karaOKEY/releases/download/../x.exe",
            "https://github.com/komsky/karaOKEY/releases/download/nightly/x.exe?y=1",
            "https://github.com/komsky/karaOKEY/releases/download/nightly/x.exe#frag",
            "https://github.com/komsky/karaOKEY/releases/download/nightly/%2e%2e/x.exe",
            "https://github.com/komsky/karaOKEY/releases/download/nightly\\x.exe",
            "https://github.com/komsky/karaOKEY/releases/download/nightly/sub/x.exe",
            "https://github.com/komsky/karaOKEY/releases/download/nightly/",
            "https://github.com/komsky/karaOKEY/releases/download/nightly/notes.txt",
            "https://github.com/komsky/karaOKEY/releases/download/nightly/x.exe.zip",
            "https://github.com/komsky/karaOKEY/archive/nightly/x.exe",
            "https://github.com/komsky/karaOKEY2/releases/download/nightly/x.exe",
            "https://github.com/komsky/karaOKEY/releases/download/nightly/x.exe/",
            "",
        ] {
            assert!(!is_allowed_url(bad), "{bad}");
            assert!(file_name_of(bad).is_none());
        }
    }

    #[test]
    fn parses_release_fixture() {
        let info = parse_release(FIXTURE, "0.1.8").unwrap();
        assert!(info.available);
        assert_eq!(info.version, "0.1.9");
        assert_eq!(info.current_version, "0.1.8");
        assert_eq!(
            info.setup_url,
            "https://github.com/komsky/karaOKEY/releases/download/nightly/KaraOKEY_0.1.9_x64-setup.exe"
        );
        assert_eq!(info.size_bytes, 41_234_567);
        assert_eq!(info.published_at, "2026-12-06T18:20:11Z");
        assert!(info.notes.starts_with("## 0.1.9\n"));
        assert!(!info.notes.contains('\r'));

        assert!(!parse_release(FIXTURE, "0.1.9").unwrap().available);
        assert!(!parse_release(FIXTURE, "0.2.0").unwrap().available);
        let json = serde_json::to_value(parse_release(FIXTURE, "0.1.8").unwrap()).unwrap();
        assert_eq!(json["setupUrl"], info.setup_url.as_str());
        assert_eq!(json["sizeBytes"], 41_234_567);
    }

    #[test]
    fn rejects_bad_releases() {
        assert!(parse_release("not json", "0.1.8").is_err());
        assert!(parse_release(r#"{"body":"x","assets":[]}"#, "0.1.8").is_err());
        let foreign = r#"{"assets":[{"name":"KaraOKEY_0.1.9_x64-setup.exe","size":1,
            "browser_download_url":"https://evil.example/KaraOKEY_0.1.9_x64-setup.exe"}]}"#;
        assert!(parse_release(foreign, "0.1.8").is_err());
        let minimal = r#"{"assets":[{"name":"KaraOKEY_0.2.0_x64-setup.exe",
            "browser_download_url":"https://github.com/komsky/karaOKEY/releases/download/nightly/KaraOKEY_0.2.0_x64-setup.exe"}]}"#;
        let info = parse_release(minimal, "0.1.8").unwrap();
        assert!(info.available && info.notes.is_empty() && info.size_bytes == 0);
    }
}
