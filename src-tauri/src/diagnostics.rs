//! Diagnostics report + self-test (Settings > Diagnostics, and failed import rows).
//!
//! `diagnostics_report { client?, save? }` builds a plain-text report: app version, OS, WebView version, GPU names,
//! analyzer ping (device, ONNX providers, package versions), models, supervisor crash history, the last import's
//! parameters (redacted), settings (redacted), what the UI adds in `client` (mics, library stats, user agent,
//! recent import errors) and the last 300 lines of logs/analyzer.log. Every part goes through `redact` (pattern
//! based + the secret values found in settings), so tokens / cookies / signatures never appear. With `save: true`
//! it is written to `<app data>/diagnostics/karaokey-diagnostics-<time>.txt` and the folder is opened.
//!
//! `analyzer_self_test` runs: start + ping the analyzer, then the analyzer's `self_test` (decode the bundled MP3 and
//! M4A, SwiftF0, a synthetic end-to-end import) and returns pass / fail with timings per step.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime};

use crate::analyzer::{self, AnalyzerState};
use crate::paths::{self, Res};
use crate::redact;

const LOG_LINES: usize = 300;

/// `YYYY-MM-DDTHH:MM:SSZ` (UTC) without a date crate.
pub fn now_iso() -> String {
    let secs = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    iso_from_secs(secs)
}

pub fn iso_from_secs(secs: u64) -> String {
    let (y, m, d) = civil_from_days((secs / 86_400) as i64);
    let s = secs % 86_400;
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", s / 3600, (s % 3600) / 60, s % 60)
}

/// Howard Hinnant's days -> civil date.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Last `n` lines of a text file (reads at most the final 2 MB).
pub fn tail_lines(path: &Path, n: usize) -> Vec<String> {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(path) else { return vec![] };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(2 * 1024 * 1024);
    if f.seek(SeekFrom::Start(start)).is_err() {
        return vec![];
    }
    let mut buf = Vec::new();
    let _ = f.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<&str> = text.lines().collect();
    if start > 0 && !lines.is_empty() {
        lines.remove(0); // partial first line
    }
    let from = lines.len().saturating_sub(n);
    lines[from..].iter().map(|s| s.to_string()).collect()
}

/// Run a small command with a deadline; stdout (trimmed) or None. Never inherits our stdin.
fn run_quiet(program: &str, args: &[&str], limit: Duration) -> Option<String> {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().ok()?;
    let t0 = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if t0.elapsed() < limit => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let out = child.wait_with_output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

fn os_version() -> String {
    #[cfg(windows)]
    {
        run_quiet("cmd", &["/C", "ver"], Duration::from_secs(5)).unwrap_or_else(|| "Windows (version unknown)".into())
    }
    #[cfg(target_os = "macos")]
    {
        format!("macOS {}", run_quiet("sw_vers", &["-productVersion"], Duration::from_secs(5)).unwrap_or_default())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|t| t.lines().find_map(|l| l.strip_prefix("PRETTY_NAME=").map(|v| v.trim_matches('"').to_string())))
            .unwrap_or_else(|| "Linux".into())
    }
}

fn gpus() -> String {
    #[cfg(windows)]
    {
        run_quiet(
            "powershell",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + ' (driver ' + $_.DriverVersion + ')' }",
            ],
            Duration::from_secs(10),
        )
        .unwrap_or_else(|| "unknown".into())
    }
    #[cfg(not(windows))]
    {
        run_quiet("sh", &["-c", "lspci 2>/dev/null | grep -iE 'vga|3d|display'"], Duration::from_secs(5)).unwrap_or_else(|| "unknown".into())
    }
}

fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

fn section(out: &mut String, title: &str) {
    out.push_str(&format!("\n== {title} ==\n"));
}

/// Builds the report text (already redacted).
pub async fn build_report<R: Runtime>(app: &AppHandle<R>, client: &Value) -> String {
    let state = app.state::<AnalyzerState>();
    let settings = paths::read_settings(app);
    let mut secrets = vec![];
    redact::collect_secrets(&settings, &mut secrets);
    redact::collect_secrets(client, &mut secrets);
    let mut out = String::new();
    out.push_str("KaraOKEY diagnostics report\n");
    out.push_str("Secrets (Suno token, cookies, signed links) are removed from this report.\n");
    out.push_str(&format!("Generated: {}\n", now_iso()));

    section(&mut out, "App");
    out.push_str(&format!("Version: {}\n", app.package_info().version));
    out.push_str(&format!("OS: {} {} / {}\n", std::env::consts::OS, std::env::consts::ARCH, os_version()));
    out.push_str(&format!("WebView: {}\n", tauri::webview_version().unwrap_or_else(|e| format!("unknown ({e})"))));
    if let Some(ua) = client.get("userAgent").and_then(|v| v.as_str()) {
        out.push_str(&format!("User agent: {ua}\n"));
    }
    let gpu = tauri::async_runtime::spawn_blocking(gpus).await.unwrap_or_default();
    out.push_str(&format!("GPU: {}\n", gpu.replace('\n', "; ")));
    out.push_str(&format!(
        "Data dir: {}\nLibrary dir: {}\nConfig dir: {}\n",
        paths::app_data_root(app).map(|p| p.display().to_string()).unwrap_or_default(),
        paths::library_dir(app).map(|p| p.display().to_string()).unwrap_or_default(),
        app.path().app_config_dir().map(|p| p.display().to_string()).unwrap_or_default(),
    ));

    section(&mut out, "Analyzer");
    let ready = match analyzer::runtime(app) {
        Ok(rt) => {
            out.push_str(&format!(
                "uv: {}\nproject: {}\nvenv: {} ({})\n",
                rt.uv.display(),
                rt.project.display(),
                rt.venv.display(),
                if analyzer::venv_ready(&rt) { "ready" } else { "NOT SET UP" }
            ));
            analyzer::venv_ready(&rt)
        }
        Err(e) => {
            out.push_str(&format!("runtime: {e}\n"));
            false
        }
    };
    out.push_str(&format!(
        "process: {}, started {} time(s)\n",
        if state.sup.is_running() { "running" } else { "not running" },
        state.sup.start_count()
    ));
    for (job, method, stage) in state.sup.running_jobs() {
        out.push_str(&format!("running job: {job} ({method}) at stage {stage}\n"));
    }
    let crashes = state.sup.crash_history();
    if crashes.is_empty() {
        out.push_str("crashes this session: none\n");
    } else {
        out.push_str("crashes this session:\n");
        for c in crashes {
            out.push_str(&format!("  {c}\n"));
        }
    }
    if ready {
        match analyzer::call(app, "ping", json!({})).await {
            Ok(v) => out.push_str(&format!("ping: {}\n", pretty(&v))),
            Err(e) => out.push_str(&format!("ping FAILED: {e}\n")),
        }
        match analyzer::call(app, "models", json!({})).await {
            Ok(v) => {
                out.push_str("models:\n");
                for m in v.get("models").and_then(|m| m.as_array()).into_iter().flatten() {
                    out.push_str(&format!(
                        "  {:<28} {:>7} MB  {}{}{}\n",
                        m["name"].as_str().unwrap_or("?"),
                        m["sizeMb"].as_f64().unwrap_or(0.0),
                        if m["installed"] == true { "installed" } else if m["available"] == true { "not downloaded" } else { "not available (extra not installed)" },
                        m.get("partialBytes").and_then(|b| b.as_u64()).map(|b| format!(", {} MB partial", b / 1_000_000)).unwrap_or_default(),
                        m.get("error").and_then(|e| e.as_str()).map(|e| format!(", last error: {e}")).unwrap_or_default(),
                    ));
                }
            }
            Err(e) => out.push_str(&format!("models FAILED: {e}\n")),
        }
    }

    section(&mut out, "Last import");
    let last = state.last_import.lock().ok().and_then(|g| g.clone()).or_else(|| {
        let p = analyzer::log_path(app)?.parent()?.join("last-import.json");
        serde_json::from_str::<Value>(&std::fs::read_to_string(p).ok()?).ok()
    });
    out.push_str(&match last {
        Some(v) => pretty(&redact::redact_json(&v, &secrets)),
        None => "(none recorded)".into(),
    });
    out.push('\n');

    section(&mut out, "Settings (secrets removed)");
    out.push_str(&pretty(&redact::redact_json(&settings, &secrets)));
    out.push('\n');

    for (key, title) in [("mics", "Microphones"), ("library", "Library"), ("importErrors", "Recent import errors"), ("extra", "UI")] {
        if let Some(v) = client.get(key) {
            section(&mut out, title);
            out.push_str(&match v {
                Value::String(s) => s.clone(),
                other => pretty(&redact::redact_json(other, &secrets)),
            });
            out.push('\n');
        }
    }

    section(&mut out, &format!("Analyzer log (last {LOG_LINES} lines)"));
    match analyzer::log_path(app) {
        Some(p) if p.is_file() => {
            out.push_str(&format!("({})\n", p.display()));
            for l in tail_lines(&p, LOG_LINES) {
                out.push_str(&l);
                out.push('\n');
            }
        }
        _ => out.push_str("(no log yet)\n"),
    }
    redact::redact(&out, &secrets)
}

fn file_stamp() -> String {
    now_iso().replace(['-', ':'], "").replace('T', "-").trim_end_matches('Z').to_string()
}

/// `{ text, path? }`. `client`: what the UI knows (mics, library stats, userAgent, importErrors, extra).
#[tauri::command]
pub async fn diagnostics_report(app: AppHandle, client: Option<Value>, save: Option<bool>) -> Res<Value> {
    let client = client.unwrap_or_else(|| json!({}));
    let text = build_report(&app, &client).await;
    if save != Some(true) {
        return Ok(json!({ "text": text }));
    }
    let dir: PathBuf = paths::app_data_root(&app)?.join("diagnostics");
    let path = dir.join(format!("karaokey-diagnostics-{}.txt", file_stamp()));
    paths::atomic_write(&path, text.replace('\n', if cfg!(windows) { "\r\n" } else { "\n" }).as_bytes())?;
    let _ = crate::commands::open_path(dir.to_string_lossy().into_owned());
    Ok(json!({ "text": text, "path": path.to_string_lossy() }))
}

/// `{ ok, totalMs, steps: [{ name, label, ok, ms, detail }] }`
#[tauri::command]
pub async fn analyzer_self_test(app: AppHandle, job_id: Option<String>) -> Value {
    let t0 = Instant::now();
    let mut steps = vec![];
    let ready = analyzer::runtime(&app).map(|rt| analyzer::venv_ready(&rt)).unwrap_or(false);
    let ping_t = Instant::now();
    let ping = if ready {
        analyzer::call(&app, "ping", json!({})).await
    } else {
        Err("AI analyzer not set up yet (Settings > Run setup again, or the setup wizard)".to_string())
    };
    let ping_ok = ping.is_ok();
    steps.push(json!({
        "name": "ping",
        "label": "Start the analyzer + ping",
        "ok": ping_ok,
        "ms": ping_t.elapsed().as_millis() as u64,
        "detail": match &ping {
            Ok(v) => format!(
                "analyzer {} on Python {}, device {}, providers {}",
                v["version"].as_str().unwrap_or("?"),
                v["python"].as_str().unwrap_or("?"),
                v["device"].as_str().unwrap_or("?"),
                v["providers"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(", ")).unwrap_or_default()
            ),
            Err(e) => e.clone(),
        },
    }));
    if ping_ok {
        let jid = job_id.unwrap_or_else(|| format!("self-test-{}", t0.elapsed().as_nanos()));
        match analyzer::call(&app, "self_test", json!({ "jobId": jid })).await {
            Ok(v) => steps.extend(v.get("steps").and_then(|s| s.as_array()).cloned().unwrap_or_default()),
            Err(e) => steps.push(json!({"name": "self_test", "label": "Analyzer self-test", "ok": false, "ms": 0, "detail": e})),
        }
    } else {
        for (name, label) in [
            ("decode-mp3", "Decode MP3"),
            ("decode-m4a", "Decode M4A (AAC)"),
            ("pitch-swiftf0", "Pitch (SwiftF0)"),
            ("import", "Import a test song end to end"),
        ] {
            steps.push(json!({"name": name, "label": label, "ok": false, "skipped": true, "ms": 0, "detail": "skipped: the analyzer did not start"}));
        }
    }
    let ok = steps.iter().all(|s| s["ok"] == true);
    let res = json!({ "ok": ok, "totalMs": t0.elapsed().as_millis() as u64, "steps": steps, "at": now_iso() });
    let sink = analyzer::TauriSink::new(&app);
    crate::sidecar::Sink::log(
        &sink,
        &format!("[self-test] {}", if ok { "PASSED".to_string() } else { format!("FAILED: {}", res["steps"]) }),
    );
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_dates() {
        assert_eq!(iso_from_secs(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_from_secs(1_796_507_793), "2026-12-05T21:56:33Z");
        assert_eq!(iso_from_secs(951_782_400), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn tails_last_lines() {
        let p = std::env::temp_dir().join(format!("karaokey-tail-{}.log", std::process::id()));
        let text: String = (0..1000).map(|i| format!("line {i}\n")).collect();
        std::fs::write(&p, text).unwrap();
        let t = tail_lines(&p, 300);
        assert_eq!(t.len(), 300);
        assert_eq!(t[0], "line 700");
        assert_eq!(t[299], "line 999");
        let _ = std::fs::remove_file(&p);
        assert!(tail_lines(Path::new("/no/such/file"), 5).is_empty());
    }
}
