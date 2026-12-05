//! Well-known locations: settings file, library folder, analyzer runtime dirs.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_fs::FsExt;

pub type Res<T> = Result<T, String>;

pub fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// `<app config dir>/settings.json`
pub fn settings_path<R: Runtime>(app: &AppHandle<R>) -> Res<PathBuf> {
    Ok(app.path().app_config_dir().map_err(err)?.join("settings.json"))
}

pub fn read_settings<R: Runtime>(app: &AppHandle<R>) -> Value {
    let Ok(p) = settings_path(app) else {
        return Value::Object(Map::new());
    };
    match std::fs::read(&p) {
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
                Ok(v @ Value::Object(_)) => v,
                _ => Value::Object(Map::new()),
            }
        }
        Err(_) => Value::Object(Map::new()),
    }
}

pub fn write_settings<R: Runtime>(app: &AppHandle<R>, value: &Value) -> Res<()> {
    let p = settings_path(app)?;
    let text = serde_json::to_string_pretty(value).map_err(err)?;
    atomic_write(&p, text.as_bytes())
}

/// Write via temp file + rename so a crash never leaves a half-written file.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Res<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp-karaokey");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, bytes).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        // Rename over an existing file can fail on Windows if it is open elsewhere: fall back.
        let _ = std::fs::remove_file(&tmp);
        std::fs::write(path, bytes).map_err(|e2| format!("write {}: {e2} ({e})", path.display()))?;
    }
    Ok(())
}

/// Default: `%USERPROFILE%\Music\KaraOKEY` (the user's Music known folder), overridable via
/// the `libraryDir` setting.
pub fn library_dir<R: Runtime>(app: &AppHandle<R>) -> Res<PathBuf> {
    let settings = read_settings(app);
    if let Some(s) = settings.get("libraryDir").and_then(|v| v.as_str()) {
        if !s.trim().is_empty() {
            return Ok(PathBuf::from(s.trim()));
        }
    }
    default_library_dir(app)
}

pub fn default_library_dir<R: Runtime>(app: &AppHandle<R>) -> Res<PathBuf> {
    let music = app
        .path()
        .audio_dir()
        .or_else(|_| app.path().home_dir().map(|h| h.join("Music")))
        .map_err(err)?;
    Ok(music.join("KaraOKEY"))
}

/// Root for heavy runtime data (analyzer venv, Python, uv cache, models, logs).
/// Windows: `%LOCALAPPDATA%\KaraOKEY`; elsewhere the Tauri app-local-data dir.
pub fn app_data_root<R: Runtime>(app: &AppHandle<R>) -> Res<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            return Ok(PathBuf::from(local).join("KaraOKEY"));
        }
    }
    app.path().app_local_data_dir().map_err(err)
}

/// Let the webview reach files under `dir` via the asset protocol (convertFileSrc) and plugin-fs.
pub fn allow_dir<R: Runtime>(app: &AppHandle<R>, dir: &Path) {
    let _ = app.asset_protocol_scope().allow_directory(dir, true);
    if let Some(scope) = app.try_fs_scope() {
        let _ = scope.allow_directory(dir, true);
    }
}
