//! Python analyzer sidecar (W2's `karaokey-analyzer serve`), run through `uv`.
//!
//! Protocol (docs/contracts.md): NDJSON over stdio.
//!   request  `{"id": 1, "method": "...", "params": {...}}`
//!   response `{"id": 1, "result": ...}` | `{"id": 1, "error": {"message": "..."}}`
//!   event    `{"event": "progress", ...}`  -> Tauri event `analyzer-event` (payload = the object)
//!   stderr / non-JSON stdout lines         -> Tauri event `analyzer-log` (payload = string)
//!
//! Runtime layout (Windows; other OSes use the Tauri app-local-data dir):
//!   %LOCALAPPDATA%\KaraOKEY\analyzer-src    writable copy of the bundled analyzer project
//!   %LOCALAPPDATA%\KaraOKEY\analyzer-venv   UV_PROJECT_ENVIRONMENT
//!   %LOCALAPPDATA%\KaraOKEY\python          UV_PYTHON_INSTALL_DIR
//!   %LOCALAPPDATA%\KaraOKEY\uv-cache        UV_CACHE_DIR
//!   %LOCALAPPDATA%\KaraOKEY\models          KARAOKEY_MODELS
//!   %LOCALAPPDATA%\KaraOKEY\logs\analyzer.log

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::paths::{self, err, Res};
use crate::redact;
use crate::sidecar::{for_each_line, Sink, Supervisor};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Default)]
pub struct AnalyzerState {
    pub sup: Supervisor,
    setup_running: AtomicBool,
    /// last `import` request (redacted) + outcome, for diagnostics; also persisted to logs/last-import.json
    pub last_import: Mutex<Option<Value>>,
}

impl AnalyzerState {
    /// Stop the sidecar (if any): close stdin (graceful), then kill; fail its pending calls.
    pub fn stop(&self) {
        self.sup.stop();
    }
}

/// Tauri side of the supervisor: `analyzer-event` / `analyzer-log` events + logs/analyzer.log (redacted).
pub struct TauriSink<R: Runtime> {
    app: AppHandle<R>,
    file: Mutex<Option<std::fs::File>>,
    secrets: Vec<String>,
}

impl<R: Runtime> TauriSink<R> {
    pub fn new(app: &AppHandle<R>) -> Self {
        let mut secrets = vec![];
        redact::collect_secrets(&paths::read_settings(app), &mut secrets);
        TauriSink { app: app.clone(), file: Mutex::new(log_file(app)), secrets }
    }
}

impl<R: Runtime> Sink for TauriSink<R> {
    fn event(&self, v: Value) {
        let _ = self.app.emit("analyzer-event", v);
    }
    fn log(&self, line: &str) {
        let line = redact::redact(line, &self.secrets);
        let _ = self.app.emit("analyzer-log", &line);
        if let Ok(mut f) = self.file.lock() {
            if let Some(f) = f.as_mut() {
                let _ = writeln!(f, "{line}");
            }
        }
    }
}

// ---------------------------------------------------------------- locations

pub struct Rt {
    pub uv: PathBuf,
    pub root: PathBuf,
    pub project: PathBuf,
    pub venv: PathBuf,
}

fn exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// Bundled `resources/bin/uv(.exe)` first, then PATH, then common install locations.
fn find_uv<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("KARAOKEY_UV") {
        return Some(PathBuf::from(p));
    }
    if let Ok(res) = app.path().resource_dir() {
        let p = res.join("resources").join("bin").join(exe("uv"));
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let p = dir.join(exe("uv"));
            if p.is_file() {
                return Some(p);
            }
        }
    }
    let home = app.path().home_dir().ok()?;
    [".local/bin", ".cargo/bin"]
        .iter()
        .map(|d| home.join(d).join(exe("uv")))
        .find(|p| p.is_file())
}

/// Where the analyzer project source comes from.
fn source_project<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("KARAOKEY_ANALYZER_DIR") {
        return Some(PathBuf::from(p));
    }
    // Dev builds: run straight from the repo so analyzer edits apply immediately.
    if cfg!(debug_assertions) {
        let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("analyzer");
        if dev.join("pyproject.toml").is_file() {
            return Some(dev);
        }
    }
    let res = app.path().resource_dir().ok()?.join("resources").join("analyzer");
    res.join("pyproject.toml").is_file().then_some(res)
}

pub(crate) fn runtime<R: Runtime>(app: &AppHandle<R>) -> Res<Rt> {
    let root = paths::app_data_root(app)?;
    let uv = find_uv(app).ok_or_else(|| {
        "uv not found (expected bundled resources/bin/uv.exe or uv on PATH)".to_string()
    })?;
    // Repo checkout (dev) or KARAOKEY_ANALYZER_DIR: use in place. Bundled (read-only Program
    // Files): run from a writable copy made by analyzer_setup.
    let project = match source_project(app) {
        Some(p) if !is_bundled(app, &p) => p,
        _ => root.join("analyzer-src"),
    };
    Ok(Rt { uv, venv: root.join("analyzer-venv"), project, root })
}

fn is_bundled<R: Runtime>(app: &AppHandle<R>, p: &Path) -> bool {
    app.path().resource_dir().map(|r| p.starts_with(r)).unwrap_or(false)
}

pub(crate) fn venv_ready(rt: &Rt) -> bool {
    rt.venv.join("pyvenv.cfg").is_file()
}

fn apply_env(cmd: &mut Command, rt: &Rt) {
    let r = &rt.root;
    cmd.env("UV_PROJECT_ENVIRONMENT", &rt.venv)
        .env("UV_PYTHON_INSTALL_DIR", r.join("python"))
        .env("UV_CACHE_DIR", r.join("uv-cache"))
        .env("UV_PYTHON_PREFERENCE", "only-managed")
        .env("UV_LINK_MODE", "copy")
        .env("UV_NO_PROGRESS", "1")
        .env("NO_COLOR", "1")
        .env("KARAOKEY_MODELS", r.join("models"))
        .env("HF_HOME", r.join("models").join("hf"))
        .env("TORCH_HOME", r.join("models").join("torch"))
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .env_remove("VIRTUAL_ENV")
        .current_dir(r);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

fn log_file<R: Runtime>(app: &AppHandle<R>) -> Option<std::fs::File> {
    let dir = paths::app_data_root(app).ok()?.join("logs");
    std::fs::create_dir_all(&dir).ok()?;
    std::fs::OpenOptions::new().create(true).append(true).open(dir.join("analyzer.log")).ok()
}

pub fn log_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    Some(paths::app_data_root(app).ok()?.join("logs").join("analyzer.log"))
}

fn emit_log<R: Runtime>(app: &AppHandle<R>, file: &mut Option<std::fs::File>, line: &str) {
    let line = redact::redact(line, &[]);
    let _ = app.emit("analyzer-log", &line);
    if let Some(f) = file.as_mut() {
        let _ = writeln!(f, "{line}");
    }
}

// ---------------------------------------------------------------- sidecar process

/// The command that starts the sidecar (stdio is configured by the supervisor).
fn sidecar_command<R: Runtime>(app: &AppHandle<R>) -> Res<Command> {
    let rt = runtime(app)?;
    if !venv_ready(&rt) {
        return Err("Analyzer is not set up yet (run Set up AI analyzer)".into());
    }
    refresh_if_stale(app, &rt)?;
    if !rt.project.join("pyproject.toml").is_file() {
        return Err(format!("Analyzer project missing at {} (run setup again)", rt.project.display()));
    }
    // Preferred: the venv's interpreter directly (one process, so kill() really stops it).
    // Fallback: `uv run --no-sync karaokey-analyzer serve` as in docs/contracts.md.
    let py = venv_python(&rt);
    let has_main = rt.project.join("src").join("karaokey_analyzer").join("__main__.py").is_file();
    let mut cmd;
    if py.is_file() && has_main && std::env::var_os("KARAOKEY_ANALYZER_VIA_UV").is_none() {
        cmd = Command::new(&py);
        cmd.arg("-m").arg("karaokey_analyzer").arg("serve");
    } else {
        cmd = Command::new(&rt.uv);
        cmd.arg("run")
            .arg("--project")
            .arg(&rt.project)
            .arg("--no-sync")
            .arg("karaokey-analyzer")
            .arg("serve");
    }
    apply_env(&mut cmd, &rt);
    if let Some(bin) = py.parent() {
        let mut dirs = vec![bin.to_path_buf()];
        if let Some(path) = std::env::var_os("PATH") {
            dirs.extend(std::env::split_paths(&path));
        }
        if let Ok(joined) = std::env::join_paths(dirs) {
            cmd.env("PATH", joined);
        }
    }
    Ok(cmd)
}

fn venv_python(rt: &Rt) -> PathBuf {
    if cfg!(windows) {
        rt.venv.join("Scripts").join("python.exe")
    } else {
        rt.venv.join("bin").join("python")
    }
}

/// Send one request (starts / restarts the sidecar as needed). Per-method timeouts, heartbeat for long jobs and
/// the one automatic retry after a start-up crash are in sidecar.rs.
pub async fn call<R: Runtime>(app: &AppHandle<R>, method: &str, params: Value) -> Res<Value> {
    let state = app.state::<AnalyzerState>();
    let sink: Arc<dyn Sink> = Arc::new(TauriSink::new(app));
    let app2 = app.clone();
    let make = move || sidecar_command(&app2);
    if method == "import" {
        record_import(app, &state, &params, None);
        sink.log(&format!(
            "[import] {}",
            redact::redact_json(&params, &[])
        ));
    }
    let res = state.sup.call(&make, sink.clone(), method, params.clone()).await;
    if method == "import" {
        record_import(app, &state, &params, Some(&res));
    }
    res
}

/// Remember the last import (redacted) for the diagnostics report, in memory and in logs/last-import.json.
fn record_import<R: Runtime>(app: &AppHandle<R>, state: &AnalyzerState, params: &Value, res: Option<&Res<Value>>) {
    let mut secrets = vec![];
    redact::collect_secrets(params, &mut secrets);
    redact::collect_secrets(&paths::read_settings(app), &mut secrets);
    let outcome = match res {
        None => json!({"status": "running"}),
        Some(Ok(v)) => json!({"status": "ok", "songDir": v.get("songDir"), "warnings": v.get("warnings")}),
        Some(Err(e)) => json!({"status": "failed", "error": e}),
    };
    let rec = redact::redact_json(
        &json!({"at": crate::diagnostics::now_iso(), "params": params, "outcome": outcome}),
        &secrets,
    );
    if let Ok(mut g) = state.last_import.lock() {
        *g = Some(rec.clone());
    }
    if let Some(p) = log_path(app).and_then(|p| p.parent().map(|d| d.join("last-import.json"))) {
        let _ = paths::atomic_write(&p, serde_json::to_string_pretty(&rec).unwrap_or_default().as_bytes());
    }
}

#[tauri::command]
pub async fn analyzer_call(app: AppHandle, method: String, params: Option<Value>) -> Res<Value> {
    call(&app, &method, params.unwrap_or_else(|| json!({}))).await
}

#[tauri::command]
pub fn analyzer_stop(state: tauri::State<AnalyzerState>) {
    state.stop();
}

/// `{ installed, device?, version?, python?, message? }` (AnalyzerStatus in src/platform/types.ts).
#[tauri::command]
pub async fn analyzer_status(app: AppHandle) -> Value {
    let rt = match runtime(&app) {
        Ok(rt) => rt,
        Err(e) => return json!({ "installed": false, "message": e }),
    };
    if !venv_ready(&rt) {
        return json!({ "installed": false, "message": "AI analyzer not set up yet" });
    }
    match call(&app, "ping", json!({})).await {
        Ok(v) => {
            let mut out = json!({ "installed": true });
            if let (Value::Object(o), Value::Object(r)) = (&mut out, v) {
                for (k, val) in r {
                    o.entry(k).or_insert(val);
                }
            }
            out
        }
        Err(e) => json!({ "installed": false, "message": e }),
    }
}

// ---------------------------------------------------------------- setup

fn copy_project(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        let n = name.to_string_lossy();
        if matches!(n.as_ref(), ".venv" | "__pycache__" | ".pytest_cache" | ".mypy_cache" | ".ruff_cache" | "build" | "dist")
            || n.ends_with(".egg-info")
        {
            continue;
        }
        let to = dst.join(&name);
        if entry.file_type()?.is_dir() {
            copy_project(&entry.path(), &to)?;
        } else {
            std::fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

/// Names under `[project.optional-dependencies]` and `[tool.karaokey] setup-extras = [...]`.
fn pyproject_extras(project: &Path) -> (Vec<String>, Option<Vec<String>>) {
    let Ok(text) = std::fs::read_to_string(project.join("pyproject.toml")) else { return (vec![], None) };
    let mut section = String::new();
    let mut declared = Vec::new();
    let mut explicit = None;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with('[') && !t.starts_with("[[") && t.ends_with(']') && !t.contains('"') {
            section = t.to_string();
            continue;
        }
        let Some((k, v)) = t.split_once('=') else { continue };
        let k = k.trim().trim_matches('"').to_string();
        if section == "[project.optional-dependencies]" && !k.is_empty() && !k.starts_with('#') {
            declared.push(k);
        } else if section == "[tool.karaokey]" && k == "setup-extras" {
            explicit = Some(
                v.trim()
                    .trim_matches(|c| c == '[' || c == ']')
                    .split(',')
                    .map(|s| s.trim().trim_matches('"').trim_matches('\'').to_string())
                    .filter(|s| !s.is_empty())
                    .collect(),
            );
        }
    }
    (declared, explicit)
}

/// Which extras to try, best first. Explicit config (env KARAOKEY_UV_EXTRAS or
/// `[tool.karaokey] setup-extras`) wins; otherwise all extras, then the essential ones, then none.
fn extras_attempts(project: &Path) -> Vec<Vec<String>> {
    if let Ok(v) = std::env::var("KARAOKEY_UV_EXTRAS") {
        return vec![v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()];
    }
    let (declared, explicit) = pyproject_extras(project);
    if let Some(e) = explicit {
        return vec![e, vec![]];
    }
    let mut attempts = Vec::new();
    let all: Vec<String> = declared.iter().filter(|e| e.as_str() != "full").cloned().collect();
    if !all.is_empty() {
        attempts.push(all);
    }
    let essential: Vec<String> = declared
        .iter()
        .filter(|e| matches!(e.as_str(), "separation" | "align"))
        .cloned()
        .collect();
    if !essential.is_empty() && Some(&essential) != attempts.first() {
        attempts.push(essential);
    }
    attempts.push(vec![]);
    attempts
}

fn uv_sync<R: Runtime>(app: &AppHandle<R>, rt: &Rt, extras: &[String]) -> Res<()> {
    let mut cmd = Command::new(&rt.uv);
    cmd.arg("sync")
        .arg("--project")
        .arg(&rt.project)
        .arg("--python")
        .arg("3.11")
        .arg("--no-dev");
    for extra in extras {
        cmd.arg("--extra").arg(extra);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    apply_env(&mut cmd, rt);
    let mut file = log_file(app);
    emit_log(
        app,
        &mut file,
        &format!("$ uv sync --python 3.11 --no-dev {}", extras.iter().map(|e| format!("--extra {e}")).collect::<Vec<_>>().join(" ")),
    );
    let mut child = cmd.spawn().map_err(|e| format!("failed to run uv ({}): {e}", rt.uv.display()))?;
    let out = child.stdout.take().unwrap();
    let errp = child.stderr.take().unwrap();
    let app2 = app.clone();
    let t = std::thread::spawn(move || {
        let mut f = log_file(&app2);
        for_each_line(out, |l| emit_log(&app2, &mut f, l));
    });
    let mut last = String::new();
    for_each_line(errp, |l| {
        last = l.to_string();
        emit_log(app, &mut file, l);
    });
    let _ = t.join();
    let status = child.wait().map_err(err)?;
    if !status.success() {
        return Err(format!("uv sync failed ({status}): {last}"));
    }
    Ok(())
}

fn run_setup<R: Runtime>(app: &AppHandle<R>) -> Res<()> {
    let mut file = log_file(app);
    let mut log = |s: &str| emit_log(app, &mut file, s);
    let rt = runtime(app)?;
    let src = source_project(app).ok_or("analyzer source not found in app resources")?;
    std::fs::create_dir_all(&rt.root).map_err(err)?;
    if src != rt.project {
        log(&format!("Copying analyzer from {} ...", src.display()));
        let _ = std::fs::remove_dir_all(&rt.project);
        copy_project(&src, &rt.project).map_err(|e| format!("copy analyzer: {e}"))?;
    }
    paths::allow_dir(app, &rt.root);
    log(&format!("Using uv at {}", rt.uv.display()));
    log(&format!(
        "Installing Python 3.11 + analyzer packages into {} (first time: several minutes, a few GB) ...",
        rt.venv.display()
    ));
    let attempts = extras_attempts(&rt.project);
    let n = attempts.len();
    let mut last_err = String::new();
    let mut ok = false;
    for (i, extras) in attempts.iter().enumerate() {
        match uv_sync(app, &rt, extras) {
            Ok(()) => {
                ok = true;
                if i > 0 {
                    log("WARNING: installed without some optional analyzer features (see errors above).");
                }
                break;
            }
            Err(e) => {
                log(&format!("ERROR: {e}"));
                last_err = e;
                if i + 1 < n {
                    log("Retrying with fewer optional features ...");
                }
            }
        }
    }
    if !ok {
        return Err(last_err);
    }
    log("Analyzer packages installed.");
    let _ = std::fs::write(rt.project.join(STAMP), app_stamp(app));
    Ok(())
}

const STAMP: &str = ".karaokey-app-version";

fn app_stamp<R: Runtime>(app: &AppHandle<R>) -> String {
    app.package_info().version.to_string()
}

/// After an app update the writable analyzer copy is stale: refresh it (copy + incremental uv sync).
fn refresh_if_stale<R: Runtime>(app: &AppHandle<R>, rt: &Rt) -> Res<()> {
    let Some(src) = source_project(app) else { return Ok(()) };
    if src == rt.project {
        return Ok(());
    }
    let have = std::fs::read_to_string(rt.project.join(STAMP)).unwrap_or_default();
    if have.trim() == app_stamp(app) {
        return Ok(());
    }
    emit_log(app, &mut log_file(app), "App was updated: refreshing the AI analyzer (one-off, usually under a minute) ...");
    run_setup(app)
}

/// Installs Python + the analyzer venv with uv, streaming output as `analyzer-log` events,
/// then pings the analyzer. Returns the same shape as analyzer_status.
#[tauri::command]
pub async fn analyzer_setup(app: AppHandle) -> Res<Value> {
    let state = app.state::<AnalyzerState>();
    if state.setup_running.swap(true, Ordering::SeqCst) {
        return Err("analyzer setup already running".into());
    }
    // Windows locks files of a running interpreter: stop the sidecar before touching the venv.
    state.stop();
    let app2 = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || run_setup(&app2)).await;
    state.setup_running.store(false, Ordering::SeqCst);
    match res {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            let _ = app.emit("analyzer-log", format!("ERROR: {e}"));
            return Err(e);
        }
        Err(e) => return Err(e.to_string()),
    }
    let _ = app.emit("analyzer-log", "Starting analyzer ...");
    let status = analyzer_status(app.clone()).await;
    let _ = app.emit("analyzer-log", format!("Analyzer status: {status}"));
    if status.get("installed").and_then(|v| v.as_bool()) == Some(true) {
        Ok(status)
    } else {
        Err(status
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("analyzer did not start")
            .to_string())
    }
}
