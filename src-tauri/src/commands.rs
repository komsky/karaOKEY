//! File, settings, window and dialog commands. See COMMANDS.md.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::Response;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::paths::{self, err, Res};

/// Serialises read-modify-write of settings.json.
#[derive(Default)]
pub struct SettingsLock(pub Mutex<()>);

// ---------------------------------------------------------------- library

#[tauri::command]
pub fn library_dir(app: AppHandle) -> Res<String> {
    let dir = paths::library_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    paths::allow_dir(&app, &dir);
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn set_library_dir(app: AppHandle, lock: tauri::State<SettingsLock>, path: String) -> Res<String> {
    let _g = lock.0.lock().map_err(err)?;
    let mut settings = paths::read_settings(&app);
    let trimmed = path.trim();
    if let Value::Object(map) = &mut settings {
        if trimmed.is_empty() {
            map.remove("libraryDir");
        } else {
            map.insert("libraryDir".into(), Value::String(trimmed.to_string()));
        }
    }
    paths::write_settings(&app, &settings)?;
    drop(_g);
    library_dir(app)
}

fn is_song_txt(path: &Path) -> bool {
    let is_txt = path
        .extension()
        .map(|e| e.eq_ignore_ascii_case("txt"))
        .unwrap_or(false);
    if !is_txt {
        return false;
    }
    // Header tags live at the top; read a bounded prefix.
    use std::io::Read;
    let Ok(f) = std::fs::File::open(path) else { return false };
    let mut buf = Vec::with_capacity(8192);
    if f.take(16 * 1024).read_to_end(&mut buf).is_err() {
        return false;
    }
    let text = String::from_utf8_lossy(&buf).to_ascii_uppercase();
    text.contains("#TITLE")
}

fn scan(dir: &Path, depth: usize, max_depth: usize, out: &mut Vec<String>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut subdirs = Vec::new();
    let mut is_song = false;
    for entry in rd.flatten() {
        let p = entry.path();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() || (ft.is_symlink() && p.is_dir()) {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with('.') && name != "__MACOSX" {
                subdirs.push(p);
            }
        } else if !is_song && is_song_txt(&p) {
            is_song = true;
        }
    }
    if is_song {
        out.push(dir.to_string_lossy().into_owned());
        return;
    }
    if depth < max_depth {
        for d in subdirs {
            scan(&d, depth + 1, max_depth, out);
        }
    }
}

/// Old desktop walk (`list_song_dirs`), for the `library_index` benchmark baseline.
#[cfg(test)]
pub(crate) fn scan_dirs_for_bench(root: &Path, out: &mut Vec<String>) {
    scan(root, 0, 3, out);
}

/// Folders under `root` (root itself + 3 levels down) that contain an UltraStar .txt (#TITLE).
#[tauri::command]
pub async fn list_song_dirs(app: AppHandle, root: String) -> Res<Vec<String>> {
    let root = PathBuf::from(root);
    // A chart .txt path is accepted too: its folder is the song.
    if root.is_file() {
        return Ok(match root.parent() {
            Some(dir) if is_song_txt(&root) => {
                paths::allow_dir(&app, dir);
                vec![dir.to_string_lossy().into_owned()]
            }
            _ => vec![],
        });
    }
    if !root.is_dir() {
        return Ok(vec![]);
    }
    paths::allow_dir(&app, &root);
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        scan(&root, 0, 3, &mut out);
        out.sort_by_key(|s| s.to_lowercase());
        out
    })
    .await
    .map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    name: String,
    path: String,
    is_dir: bool,
    size: u64,
    /// ms since epoch
    modified: u64,
}

/// Non-recursive listing of a folder (files + dirs).
#[tauri::command]
pub fn list_dir(path: String) -> Res<Vec<DirEntry>> {
    let rd = std::fs::read_dir(&path).map_err(|e| format!("read_dir {path}: {e}"))?;
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let md = entry.metadata().ok();
        out.push(DirEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: entry.path().to_string_lossy().into_owned(),
            is_dir: md.as_ref().map(|m| m.is_dir()).unwrap_or(false),
            size: md.as_ref().map(|m| m.len()).unwrap_or(0),
            modified: md
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
        });
    }
    out.sort_by_key(|e| e.name.to_lowercase());
    Ok(out)
}

#[tauri::command]
pub fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}

// ---------------------------------------------------------------- text / bytes

/// Decode text files of unknown provenance: UTF-8 (with/without BOM), UTF-16 with BOM,
/// otherwise the legacy code page named by `#ENCODING:` or Windows-1252 (latin-1 superset).
pub fn decode_text(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return encoding_rs::UTF_16LE.decode_with_bom_removal(bytes).0.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return encoding_rs::UTF_16BE.decode_with_bom_removal(bytes).0.into_owned();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).to_ascii_uppercase();
    let enc = head
        .lines()
        .find_map(|l| l.trim().strip_prefix("#ENCODING:").map(|v| v.trim().to_string()))
        .and_then(|label| {
            let label = match label.as_str() {
                "CP1250" | "WINDOWS1250" => "windows-1250",
                "CP1252" | "WINDOWS1252" | "AUTO" => "windows-1252",
                other => return encoding_rs::Encoding::for_label(other.as_bytes()),
            };
            encoding_rs::Encoding::for_label(label.as_bytes())
        })
        .unwrap_or(encoding_rs::WINDOWS_1252);
    enc.decode_without_bom_handling(bytes).0.into_owned()
}

#[tauri::command]
pub async fn read_text(path: String) -> Res<String> {
    let bytes = tokio_read(&path).await?;
    Ok(decode_text(&bytes))
}

/// Returns raw bytes (arrives in JS as an ArrayBuffer).
#[tauri::command]
pub async fn read_bytes(path: String) -> Res<Response> {
    Ok(Response::new(tokio_read(&path).await?))
}

async fn tokio_read(path: &str) -> Res<Vec<u8>> {
    let p = path.to_string();
    tauri::async_runtime::spawn_blocking(move || std::fs::read(&p).map_err(|e| format!("read {p}: {e}")))
        .await
        .map_err(err)?
}

/// Writes UTF-8 (no BOM), creating parent folders. Atomic (temp + rename).
#[tauri::command]
pub fn write_text(path: String, contents: String) -> Res<()> {
    paths::atomic_write(Path::new(&path), contents.as_bytes())
}

/// Writes binary data. Accepts either a raw request body (invoke('write_bytes', bytes,
/// { headers: { path } })) or JSON args `{ path, data: number[] }`.
#[tauri::command]
pub fn write_bytes(request: tauri::ipc::Request<'_>) -> Res<()> {
    use tauri::ipc::InvokeBody;
    match request.body() {
        InvokeBody::Raw(bytes) => {
            let path = request
                .headers()
                .get("path")
                .and_then(|v| v.to_str().ok())
                .map(|s| percent_decode(s))
                .ok_or("write_bytes: missing `path` header")?;
            paths::atomic_write(Path::new(&path), bytes)
        }
        InvokeBody::Json(v) => {
            let path = v.get("path").and_then(|p| p.as_str()).ok_or("write_bytes: missing path")?;
            let data: Vec<u8> = serde_json::from_value(v.get("data").cloned().unwrap_or(Value::Null))
                .map_err(|e| format!("write_bytes: bad data: {e}"))?;
            paths::atomic_write(Path::new(path), &data)
        }
    }
}

/// Header values must be ASCII; callers may encodeURIComponent() the path.
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(b) = u8::from_str_radix(hex, 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn copy_recursive(src: &Path, dst: &Path) -> std::io::Result<u64> {
    std::fs::create_dir_all(dst)?;
    let mut n = 0;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() || from.is_dir() {
            n += copy_recursive(&from, &to)?;
        } else {
            std::fs::copy(&from, &to)?;
            n += 1;
        }
    }
    Ok(n)
}

/// Recursively copies folder `src` to `dst` (created if missing, files overwritten).
/// Returns the number of files copied.
#[tauri::command]
pub async fn copy_dir(app: AppHandle, src: String, dst: String) -> Res<u64> {
    let (s, d) = (PathBuf::from(&src), PathBuf::from(&dst));
    if !s.is_dir() {
        return Err(format!("copy_dir: {src} is not a folder"));
    }
    if d.starts_with(&s) {
        return Err("copy_dir: destination is inside source".into());
    }
    let n = tauri::async_runtime::spawn_blocking(move || copy_recursive(&s, &d))
        .await
        .map_err(err)?
        .map_err(|e| format!("copy_dir {src} -> {dst}: {e}"))?;
    paths::allow_dir(&app, Path::new(&dst));
    Ok(n)
}

#[tauri::command]
pub async fn copy_file(src: String, dst: String) -> Res<()> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(parent) = Path::new(&dst).parent() {
            std::fs::create_dir_all(parent).map_err(err)?;
        }
        std::fs::copy(&src, &dst).map(|_| ()).map_err(|e| format!("copy {src} -> {dst}: {e}"))
    })
    .await
    .map_err(err)?
}

/// Grants the webview (asset protocol + plugin-fs) access to a folder chosen at runtime.
#[tauri::command]
pub fn allow_path(app: AppHandle, path: String) {
    let p = PathBuf::from(path);
    if p.is_dir() {
        paths::allow_dir(&app, &p);
    } else {
        let _ = app.asset_protocol_scope().allow_file(&p);
    }
}

// ---------------------------------------------------------------- settings

/// All settings as a JSON **string** (`"{}"` if none) - src/platform/tauri.ts does JSON.parse.
#[tauri::command]
pub fn get_settings(app: AppHandle) -> String {
    paths::read_settings(&app).to_string()
}

/// Replaces the whole settings object (frontend does read-modify-write).
/// Accepts `{ json: string }` (what tauri.ts sends) or `{ value: object }`.
#[tauri::command]
pub fn set_settings(
    app: AppHandle,
    lock: tauri::State<SettingsLock>,
    json: Option<String>,
    value: Option<Value>,
) -> Res<()> {
    let value = match (json, value) {
        (Some(text), _) => serde_json::from_str::<Value>(&text).map_err(|e| format!("set_settings: bad JSON: {e}"))?,
        (None, Some(v)) => v,
        (None, None) => return Err("set_settings: missing `json`".into()),
    };
    let value = match value {
        Value::Object(_) => value,
        _ => return Err("set_settings: settings must be a JSON object".into()),
    };
    let _g = lock.0.lock().map_err(err)?;
    paths::write_settings(&app, &value)?;
    if let Some(dir) = value.get("libraryDir").and_then(|v| v.as_str()) {
        if !dir.trim().is_empty() {
            let _ = std::fs::create_dir_all(dir.trim());
            paths::allow_dir(&app, Path::new(dir.trim()));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- shell / window / dialogs

/// Opens a folder in Explorer (or a file with its default app).
#[tauri::command]
pub fn open_path(path: String) -> Res<()> {
    let mut cmd;
    #[cfg(windows)]
    {
        cmd = std::process::Command::new("explorer.exe");
        cmd.arg(path.replace('/', "\\"));
    }
    #[cfg(target_os = "macos")]
    {
        cmd = std::process::Command::new("open");
        cmd.arg(&path);
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        cmd = std::process::Command::new("xdg-open");
        cmd.arg(&path);
    }
    // explorer.exe returns exit code 1 even on success, so only report spawn failures.
    cmd.spawn().map(|_| ()).map_err(|e| format!("open {path}: {e}"))
}

#[tauri::command]
pub fn set_fullscreen(window: WebviewWindow, on: bool) -> Res<()> {
    window.set_fullscreen(on).map_err(err)?;
    if !on {
        let _ = window.set_focus();
    }
    Ok(())
}

#[tauri::command]
pub fn is_fullscreen(window: WebviewWindow) -> Res<bool> {
    window.is_fullscreen().map_err(err)
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle, title: Option<String>) -> Res<Option<String>> {
    let mut b = app.dialog().file();
    if let Some(t) = title {
        b = b.set_title(t);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || b.blocking_pick_folder())
        .await
        .map_err(err)?;
    Ok(match picked.and_then(|p| p.into_path().ok()) {
        Some(p) => {
            paths::allow_dir(&app, &p);
            Some(p.to_string_lossy().into_owned())
        }
        None => None,
    })
}

#[derive(Deserialize)]
pub struct FileFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

/// `filters`: `[{ name: "Audio", extensions: ["mp3","wav"] }]`. `multiple` defaults to true.
#[tauri::command]
pub async fn pick_files(
    app: AppHandle,
    filters: Option<Vec<FileFilter>>,
    multiple: Option<bool>,
    title: Option<String>,
) -> Res<Vec<String>> {
    let mut b = app.dialog().file();
    for f in filters.unwrap_or_default() {
        let exts: Vec<&str> = f.extensions.iter().map(|s| s.trim_start_matches('.')).collect();
        b = b.add_filter(f.name, &exts);
    }
    if let Some(t) = title {
        b = b.set_title(t);
    }
    let multiple = multiple.unwrap_or(true);
    let picked = tauri::async_runtime::spawn_blocking(move || {
        if multiple {
            b.blocking_pick_files().unwrap_or_default()
        } else {
            b.blocking_pick_file().into_iter().collect()
        }
    })
    .await
    .map_err(err)?;
    let mut out = Vec::new();
    for p in picked {
        if let Ok(p) = p.into_path() {
            let _ = app.asset_protocol_scope().allow_file(&p);
            out.push(p.to_string_lossy().into_owned());
        }
    }
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    version: String,
    os: String,
    library_dir: String,
    config_dir: String,
    data_dir: String,
}

#[tauri::command]
pub fn app_info(app: AppHandle) -> AppInfo {
    AppInfo {
        version: app.package_info().version.to_string(),
        os: std::env::consts::OS.to_string(),
        library_dir: paths::library_dir(&app).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
        config_dir: app
            .path()
            .app_config_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        data_dir: paths::app_data_root(&app).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_bom_and_legacy() {
        assert_eq!(decode_text(b"\xEF\xBB\xBF#TITLE:x"), "#TITLE:x");
        assert_eq!(decode_text("#TITLE:Zażółć".as_bytes()), "#TITLE:Zażółć");
        assert_eq!(decode_text(b"#TITLE:Caf\xE9"), "#TITLE:Café");
        assert_eq!(decode_text(b"#ENCODING:CP1250\n#TITLE:\xBF"), "#ENCODING:CP1250\n#TITLE:ż");
    }

    #[test]
    fn percent() {
        assert_eq!(percent_decode("C%3A%5Cx%20y"), "C:\\x y");
        assert_eq!(percent_decode("abc%"), "abc%");
    }
}
