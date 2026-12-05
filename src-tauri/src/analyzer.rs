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

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::sync::oneshot;

use crate::paths::{self, err, Res};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

struct Proc {
    child: Child,
    stdin: ChildStdin,
    alive: Arc<AtomicBool>,
    pending: Pending,
}

#[derive(Default)]
pub struct AnalyzerState {
    proc: Mutex<Option<Proc>>,
    next_id: AtomicU64,
    setup_running: AtomicBool,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

impl AnalyzerState {
    /// Stop the sidecar (if any): close stdin (graceful), then kill; fail its pending calls.
    pub fn stop(&self) {
        let taken = self.proc.lock().ok().and_then(|mut g| g.take());
        if let Some(p) = taken {
            shutdown(p);
        }
    }
}

fn shutdown(p: Proc) {
    let Proc { mut child, stdin, alive, pending } = p;
    alive.store(false, Ordering::SeqCst);
    drop(stdin); // EOF -> analyzer leaves its read loop
    for _ in 0..15 {
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
    fail_all(&pending, "analyzer stopped");
}

fn fail_all(pending: &Pending, msg: &str) {
    if let Ok(mut map) = pending.lock() {
        for (_, tx) in map.drain() {
            let _ = tx.send(Err(msg.to_string()));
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

fn runtime<R: Runtime>(app: &AppHandle<R>) -> Res<Rt> {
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

fn venv_ready(rt: &Rt) -> bool {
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

fn emit_log<R: Runtime>(app: &AppHandle<R>, file: &mut Option<std::fs::File>, line: &str) {
    let _ = app.emit("analyzer-log", line);
    if let Some(f) = file.as_mut() {
        let _ = writeln!(f, "{line}");
    }
}

/// Reads `r` splitting on `\n` and `\r` (uv progress), lossy UTF-8, calling `f` per non-empty line.
fn for_each_line(r: impl Read, mut f: impl FnMut(&str)) {
    let mut reader = BufReader::new(r);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let s = String::from_utf8_lossy(&buf);
                for part in s.split('\r') {
                    let t = part.trim_end();
                    if !t.is_empty() {
                        f(t);
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------- sidecar process

fn spawn<R: Runtime>(app: &AppHandle<R>, state: &AnalyzerState) -> Res<Proc> {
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
    let py = if cfg!(windows) {
        rt.venv.join("Scripts").join("python.exe")
    } else {
        rt.venv.join("bin").join("python")
    };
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
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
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
    let mut child = cmd.spawn().map_err(|e| format!("failed to start analyzer: {e}"))?;
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let alive = Arc::new(AtomicBool::new(true));
    let pending: Pending = Default::default();

    // stderr -> analyzer-log (+ log file + tail for error messages)
    {
        let app = app.clone();
        let tail = state.stderr_tail.clone();
        std::thread::spawn(move || {
            let mut file = log_file(&app);
            for_each_line(stderr, |line| {
                if let Ok(mut t) = tail.lock() {
                    if t.len() >= 30 {
                        t.pop_front();
                    }
                    t.push_back(line.to_string());
                }
                emit_log(&app, &mut file, line);
            });
        });
    }

    // stdout -> responses / events
    {
        let app = app.clone();
        let alive = alive.clone();
        let pending = pending.clone();
        let tail = state.stderr_tail.clone();
        std::thread::spawn(move || {
            let mut file = log_file(&app);
            for_each_line(stdout, |line| {
                let parsed: Option<Value> = serde_json::from_str(line).ok();
                match parsed {
                    Some(v) if v.get("event").is_some() => {
                        let _ = app.emit("analyzer-event", v);
                    }
                    Some(v) if v.get("id").and_then(|i| i.as_u64()).is_some() => {
                        let id = v["id"].as_u64().unwrap();
                        let tx = pending.lock().ok().and_then(|mut m| m.remove(&id));
                        if let Some(tx) = tx {
                            let res = match v.get("error") {
                                Some(e) if !e.is_null() => Err(e
                                    .get("message")
                                    .and_then(|m| m.as_str())
                                    .map(str::to_string)
                                    .unwrap_or_else(|| e.to_string())),
                                _ => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
                            };
                            let _ = tx.send(res);
                        }
                    }
                    _ => emit_log(&app, &mut file, line),
                }
            });
            alive.store(false, Ordering::SeqCst);
            // give the stderr thread a moment to collect the traceback
            std::thread::sleep(Duration::from_millis(300));
            let tail = tail
                .lock()
                .map(|t| t.iter().rev().take(8).rev().cloned().collect::<Vec<_>>().join("\n"))
                .unwrap_or_default();
            emit_log(&app, &mut file, "[analyzer process exited]");
            fail_all(&pending, &format!("Analyzer process exited.\n{tail}"));
        });
    }

    Ok(Proc { child, stdin, alive, pending })
}

/// Send one request; spawns the sidecar if needed. No timeout (imports can take minutes).
pub async fn call<R: Runtime>(app: &AppHandle<R>, method: &str, params: Value) -> Res<Value> {
    let state = app.state::<AnalyzerState>();
    let rx = {
        let mut guard = state.proc.lock().map_err(err)?;
        let dead = match guard.as_mut() {
            Some(p) => !p.alive.load(Ordering::SeqCst) || matches!(p.child.try_wait(), Ok(Some(_))),
            None => true,
        };
        if dead {
            if let Some(old) = guard.take() {
                shutdown(old);
            }
            *guard = Some(spawn(app, &state)?);
        }
        let p = guard.as_mut().unwrap();
        let id = state.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = oneshot::channel();
        p.pending.lock().map_err(err)?.insert(id, tx);
        let mut line = serde_json::to_string(&json!({ "id": id, "method": method, "params": params }))
            .map_err(err)?;
        line.push('\n');
        if let Err(e) = p.stdin.write_all(line.as_bytes()).and_then(|_| p.stdin.flush()) {
            p.pending.lock().map_err(err)?.remove(&id);
            p.alive.store(false, Ordering::SeqCst);
            return Err(format!("analyzer stdin closed: {e}"));
        }
        rx
    };
    rx.await.map_err(|_| "analyzer call dropped".to_string())?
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
    match tokio::time::timeout(Duration::from_secs(120), call(&app, "ping", json!({}))).await {
        Ok(Ok(v)) => {
            let mut out = json!({ "installed": true });
            if let (Value::Object(o), Value::Object(r)) = (&mut out, v) {
                for (k, val) in r {
                    o.entry(k).or_insert(val);
                }
            }
            out
        }
        Ok(Err(e)) => json!({ "installed": false, "message": e }),
        Err(_) => json!({ "installed": false, "message": "analyzer did not answer ping within 120 s" }),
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
