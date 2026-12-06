//! Supervised NDJSON JSON-RPC child process (the Python analyzer), independent of Tauri so it can be tested with a
//! fake sidecar script.
//!
//! - Every request has a per-method timeout (`method_timeout`); long jobs (import, download_models, self_test)
//!   have none, but a heartbeat: when a job sends no progress event for `stuck_after` (5 min), an
//!   `{event:"stuck", jobId, stage, idleSec, message}` event is emitted (and `{event:"resumed"}` when it moves again)
//!   so the UI can offer Cancel.
//! - If the process dies, every pending call fails with a clear message that includes the exit code and the last
//!   30 stderr lines; the next call starts a fresh process. A call whose process died within `startup_window`
//!   (10 s) of starting (a startup crash) is retried once automatically on a fresh process.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{json, Value};
use tokio::sync::oneshot;

pub type Res<T> = Result<T, String>;

/// Where events and log lines go (Tauri: `analyzer-event` / `analyzer-log` + log file).
pub trait Sink: Send + Sync + 'static {
    fn event(&self, v: Value);
    fn log(&self, line: &str);
}

#[derive(Clone, Debug)]
pub struct Config {
    /// a process that dies this soon after starting is a startup crash: the call is retried once
    pub startup_window: Duration,
    /// a job without progress events for this long is reported as stuck
    pub stuck_after: Duration,
    /// how often waiting calls check their deadline / heartbeat
    pub watch_every: Duration,
    /// extra time for the first call on a freshly started process (Python + numpy + onnxruntime cold start)
    pub spawn_grace: Duration,
    /// stderr lines kept for crash reports
    pub tail_lines: usize,
    /// tests: replaces every finite per-method timeout
    pub timeout_override: Option<Duration>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            startup_window: Duration::from_secs(10),
            stuck_after: Duration::from_secs(300),
            watch_every: Duration::from_secs(5),
            spawn_grace: Duration::from_secs(60),
            tail_lines: 30,
            timeout_override: None,
        }
    }
}

/// `None` = no timeout (long jobs, watched by the heartbeat instead).
pub fn method_timeout(method: &str) -> Option<Duration> {
    let s = match method {
        "ping" => 20,
        "cancel" | "shutdown" => 15,
        "models" => 60,
        "suno_info" => 90,
        "audio_info" => 120,
        "repitch" => 900,
        "import" | "download_models" | "self_test" => return None,
        _ => 600,
    };
    Some(Duration::from_secs(s))
}

enum Failure {
    Died(String),
    Rpc(String),
}

type Reply = Result<Value, Failure>;
type Pending = Arc<Mutex<HashMap<u64, (String, oneshot::Sender<Reply>)>>>;

struct Proc {
    child: Arc<Mutex<Child>>,
    stdin: ChildStdin,
    alive: Arc<AtomicBool>,
    pending: Pending,
    started: Instant,
}

struct Watch {
    last: Instant,
    stage: String,
    stuck: bool,
    method: String,
}

type Jobs = Arc<Mutex<HashMap<String, Watch>>>;

pub struct Supervisor {
    proc: Mutex<Option<Proc>>,
    next_id: AtomicU64,
    jobs: Jobs,
    crashes: Arc<Mutex<VecDeque<String>>>,
    starts: AtomicU64,
    pub config: Config,
}

impl Default for Supervisor {
    fn default() -> Self {
        Supervisor::new(Config::default())
    }
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Reads `r` splitting on `\n` and `\r` (uv progress), lossy UTF-8, calling `f` per non-empty line.
pub fn for_each_line(r: impl Read, mut f: impl FnMut(&str)) {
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

fn fmt_secs(d: Duration) -> String {
    let s = d.as_secs();
    if s < 120 {
        format!("{s} s")
    } else {
        format!("{} min", s / 60)
    }
}

impl Supervisor {
    pub fn new(config: Config) -> Self {
        Supervisor {
            proc: Mutex::new(None),
            next_id: AtomicU64::new(0),
            jobs: Default::default(),
            crashes: Default::default(),
            starts: AtomicU64::new(0),
            config,
        }
    }

    /// Stop the process (if any): close stdin (graceful), then kill; fail its pending calls.
    pub fn stop(&self) {
        let taken = self.proc.lock().ok().and_then(|mut g| g.take());
        if let Some(p) = taken {
            shutdown(p);
        }
    }

    pub fn is_running(&self) -> bool {
        self.proc.lock().ok().and_then(|mut g| g.as_mut().map(|p| !is_dead(p))).unwrap_or(false)
    }

    /// Recent crashes (newest last), for diagnostics.
    pub fn crash_history(&self) -> Vec<String> {
        self.crashes.lock().map(|c| c.iter().cloned().collect()).unwrap_or_default()
    }

    /// How many times a process was started.
    pub fn start_count(&self) -> u64 {
        self.starts.load(Ordering::SeqCst)
    }

    /// Ids of jobs currently waiting for a result, with their last stage.
    pub fn running_jobs(&self) -> Vec<(String, String, String)> {
        self.jobs
            .lock()
            .map(|j| j.iter().map(|(k, w)| (k.clone(), w.method.clone(), w.stage.clone())).collect())
            .unwrap_or_default()
    }

    fn spawn(&self, cmd: Command, sink: &Arc<dyn Sink>) -> Res<Proc> {
        let mut cmd = cmd;
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| format!("failed to start analyzer: {e}"))?;
        self.starts.fetch_add(1, Ordering::SeqCst);
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take().ok_or("no stderr")?;
        let child = Arc::new(Mutex::new(child));
        let alive = Arc::new(AtomicBool::new(true));
        let pending: Pending = Default::default();
        let tail: Arc<Mutex<VecDeque<String>>> = Default::default();
        let stderr_done = Arc::new(AtomicBool::new(false));
        let started = Instant::now();

        {
            let sink = sink.clone();
            let tail = tail.clone();
            let done = stderr_done.clone();
            let max = self.config.tail_lines;
            std::thread::spawn(move || {
                for_each_line(stderr, |line| {
                    if let Ok(mut t) = tail.lock() {
                        if t.len() >= max {
                            t.pop_front();
                        }
                        t.push_back(line.to_string());
                    }
                    sink.log(line);
                });
                done.store(true, Ordering::SeqCst);
            });
        }

        {
            let sink = sink.clone();
            let alive = alive.clone();
            let pending = pending.clone();
            let jobs = self.jobs.clone();
            let crashes = self.crashes.clone();
            let child = child.clone();
            std::thread::spawn(move || {
                for_each_line(stdout, |line| handle_stdout(line, &sink, &pending, &jobs));
                alive.store(false, Ordering::SeqCst);
                // let the stderr reader collect the traceback, then the exit code
                let t0 = Instant::now();
                while !stderr_done.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_millis(1500) {
                    std::thread::sleep(Duration::from_millis(20));
                }
                let mut status = None;
                while t0.elapsed() < Duration::from_millis(3000) {
                    match child.lock().map(|mut c| c.try_wait()) {
                        Ok(Ok(Some(s))) => {
                            status = Some(s);
                            break;
                        }
                        Ok(Ok(None)) => std::thread::sleep(Duration::from_millis(20)),
                        _ => break,
                    }
                }
                let lived = started.elapsed();
                let code = match status {
                    Some(s) => match s.code() {
                        Some(c) => format!("exit code {c}"),
                        None => format!("{s}"),
                    },
                    None => "stopped answering".to_string(),
                };
                let lines: Vec<String> = tail.lock().map(|t| t.iter().cloned().collect()).unwrap_or_default();
                let output = if lines.is_empty() {
                    "  (no output)".to_string()
                } else {
                    lines.iter().map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n")
                };
                sink.log(&format!("[analyzer process exited: {code}, after {}]", fmt_secs(lived)));
                let drained: Vec<(String, oneshot::Sender<Reply>)> =
                    pending.lock().map(|mut m| m.drain().map(|(_, v)| v).collect()).unwrap_or_default();
                if let Ok(mut c) = crashes.lock() {
                    if c.len() >= 10 {
                        c.pop_front();
                    }
                    let busy: Vec<&str> = drained.iter().map(|(m, _)| m.as_str()).collect();
                    c.push_back(format!(
                        "t={} {code} after {}; busy with [{}]; last line: {}",
                        now_secs(),
                        fmt_secs(lived),
                        busy.join(", "),
                        lines.last().cloned().unwrap_or_default()
                    ));
                }
                for (method, tx) in drained {
                    let msg = format!(
                        "The AI analyzer stopped unexpectedly ({code}, {} after it started) while working on `{method}`. \
                         It will be restarted on the next try.\nLast analyzer output:\n{output}",
                        fmt_secs(lived)
                    );
                    let _ = tx.send(Err(Failure::Died(msg)));
                }
            });
        }

        Ok(Proc { child, stdin, alive, pending, started })
    }

    /// Writes one request, starting the process first if needed. Returns (receiver, id, process start, fresh).
    fn send(
        &self,
        make: &(dyn Fn() -> Res<Command> + Send + Sync),
        sink: &Arc<dyn Sink>,
        method: &str,
        params: &Value,
    ) -> Res<(oneshot::Receiver<Reply>, u64, Pending, bool)> {
        let mut guard = self.proc.lock().map_err(|e| e.to_string())?;
        let dead = match guard.as_mut() {
            Some(p) => is_dead(p),
            None => true,
        };
        let mut fresh = false;
        if dead {
            if let Some(old) = guard.take() {
                shutdown(old);
            }
            *guard = Some(self.spawn(make()?, sink)?);
            fresh = true;
        }
        let p = guard.as_mut().unwrap();
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = oneshot::channel();
        p.pending.lock().map_err(|e| e.to_string())?.insert(id, (method.to_string(), tx));
        let mut line = serde_json::to_string(&json!({ "id": id, "method": method, "params": params })).map_err(|e| e.to_string())?;
        line.push('\n');
        if let Err(e) = p.stdin.write_all(line.as_bytes()).and_then(|_| p.stdin.flush()) {
            p.pending.lock().map_err(|e| e.to_string())?.remove(&id);
            p.alive.store(false, Ordering::SeqCst);
            return Err(format!("analyzer stdin closed: {e}"));
        }
        Ok((rx, id, p.pending.clone(), fresh))
    }

    /// Send one request and wait for its result (see module docs for timeouts, heartbeat and the startup retry).
    pub async fn call(
        &self,
        make: &(dyn Fn() -> Res<Command> + Send + Sync),
        sink: Arc<dyn Sink>,
        method: &str,
        params: Value,
    ) -> Res<Value> {
        let job_id = params.get("jobId").and_then(|j| j.as_str()).map(str::to_string);
        let timeout = method_timeout(method).map(|t| self.config.timeout_override.unwrap_or(t));
        let watched = timeout.is_none() && job_id.is_some();
        if let (true, Some(j)) = (watched, &job_id) {
            if let Ok(mut jobs) = self.jobs.lock() {
                jobs.insert(j.clone(), Watch { last: Instant::now(), stage: "starting".into(), stuck: false, method: method.into() });
            }
        }
        let mut attempt = 0;
        let out = loop {
            let (rx, id, pending, fresh) = match self.send(make, &sink, method, &params) {
                Ok(v) => v,
                Err(e) => break Err(e),
            };
            let started_at = Instant::now();
            let deadline = timeout.map(|t| started_at + t + if fresh { self.config.spawn_grace } else { Duration::ZERO });
            match self.wait(rx, deadline, job_id.as_deref().filter(|_| watched), &sink).await {
                Ok(v) => break Ok(v),
                Err(Failure::Rpc(e)) => {
                    if e.starts_with("__timeout__") {
                        if let Ok(mut m) = pending.lock() {
                            m.remove(&id);
                        }
                        let secs = timeout.map(|t| t.as_secs()).unwrap_or(0);
                        break Err(format!(
                            "The AI analyzer did not answer `{method}` within {secs} s{}. It may be busy or hung; \
                             see the analyzer log (Settings > Diagnostics).",
                            if fresh { " (plus start-up time)" } else { "" }
                        ));
                    }
                    break Err(e);
                }
                Err(Failure::Died(msg)) => {
                    let uptime = self.uptime_of_last();
                    let early = uptime.map(|u| u < self.config.startup_window).unwrap_or(false);
                    if attempt == 0 && early && method != "shutdown" {
                        attempt += 1;
                        sink.log(&format!("[analyzer crashed during start-up; restarting it and retrying `{method}` once]"));
                        continue;
                    }
                    break Err(if attempt > 0 { format!("{msg}\n(It also crashed on an automatic retry.)") } else { msg });
                }
            }
        };
        if let (true, Some(j)) = (watched, &job_id) {
            if let Ok(mut jobs) = self.jobs.lock() {
                jobs.remove(j);
            }
        }
        out
    }

    /// Lifetime of the current (dead) process, for the startup-crash check.
    fn uptime_of_last(&self) -> Option<Duration> {
        self.proc.lock().ok().and_then(|g| g.as_ref().map(|p| p.started.elapsed()))
    }

    async fn wait(&self, mut rx: oneshot::Receiver<Reply>, deadline: Option<Instant>, job: Option<&str>, sink: &Arc<dyn Sink>) -> Reply {
        loop {
            let mut slice = self.config.watch_every;
            if let Some(d) = deadline {
                let left = d.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Err(Failure::Rpc("__timeout__".into()));
                }
                slice = slice.min(left);
            }
            match tokio::time::timeout(slice, &mut rx).await {
                Ok(Ok(reply)) => return reply,
                Ok(Err(_)) => return Err(Failure::Rpc("analyzer call dropped".into())),
                Err(_) => {
                    if let Some(j) = job {
                        self.check_stuck(j, sink);
                    }
                }
            }
        }
    }

    fn check_stuck(&self, job: &str, sink: &Arc<dyn Sink>) {
        let evt = {
            let Ok(mut jobs) = self.jobs.lock() else { return };
            let Some(w) = jobs.get_mut(job) else { return };
            let idle = w.last.elapsed();
            if w.stuck || idle < self.config.stuck_after {
                return;
            }
            w.stuck = true;
            json!({
                "event": "stuck",
                "jobId": job,
                "method": w.method,
                "stage": w.stage,
                "idleSec": idle.as_secs(),
                "message": format!(
                    "No progress for {} (stuck at \"{}\"). The analyzer may be hung; you can cancel and try again.",
                    fmt_secs(idle), w.stage
                ),
            })
        };
        sink.log(&format!("[{}]", evt["message"].as_str().unwrap_or("")));
        sink.event(evt);
    }
}

fn handle_stdout(line: &str, sink: &Arc<dyn Sink>, pending: &Pending, jobs: &Jobs) {
    let parsed: Option<Value> = serde_json::from_str(line).ok();
    match parsed {
        Some(v) if v.get("event").is_some() => {
            if let Some(j) = v.get("jobId").and_then(|j| j.as_str()) {
                let resumed = jobs.lock().ok().and_then(|mut m| {
                    m.get_mut(j).map(|w| {
                        w.last = Instant::now();
                        if let Some(s) = v.get("stage").and_then(|s| s.as_str()) {
                            w.stage = s.to_string();
                        }
                        std::mem::replace(&mut w.stuck, false).then(|| w.stage.clone())
                    })
                });
                if let Some(Some(stage)) = resumed {
                    sink.event(json!({"event": "resumed", "jobId": j, "stage": stage}));
                }
            }
            sink.event(v);
        }
        Some(v) if v.get("id").and_then(|i| i.as_u64()).is_some() => {
            let id = v["id"].as_u64().unwrap();
            let tx = pending.lock().ok().and_then(|mut m| m.remove(&id));
            if let Some((_, tx)) = tx {
                let res = match v.get("error") {
                    Some(e) if !e.is_null() => Err(Failure::Rpc(
                        e.get("message").and_then(|m| m.as_str()).map(str::to_string).unwrap_or_else(|| e.to_string()),
                    )),
                    _ => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
                };
                let _ = tx.send(res);
            }
        }
        _ => sink.log(line),
    }
}

fn is_dead(p: &mut Proc) -> bool {
    !p.alive.load(Ordering::SeqCst) || matches!(p.child.lock().map(|mut c| c.try_wait()), Ok(Ok(Some(_))) | Err(_))
}

fn shutdown(p: Proc) {
    let Proc { child, stdin, alive, pending, .. } = p;
    alive.store(false, Ordering::SeqCst);
    drop(stdin); // EOF -> analyzer leaves its read loop
    for _ in 0..15 {
        if matches!(child.lock().map(|mut c| c.try_wait()), Ok(Ok(Some(_)))) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if let Ok(mut c) = child.lock() {
        let _ = c.kill();
        let _ = c.wait();
    }
    let drained: Vec<_> = pending.lock().map(|mut m| m.drain().collect()).unwrap_or_default();
    for (_, (_, tx)) in drained {
        let _ = tx.send(Err(Failure::Rpc("analyzer stopped".into())));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const FAKE: &str = r#"
import json, os, sys, time
mode = os.environ.get("FAKE_MODE", "ok")
marker = os.environ.get("FAKE_MARKER", "")
def send(o):
    sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
if mode in ("crash_once_at_start", "crash_always") and (mode == "crash_always" or not os.path.exists(marker)):
    if marker: open(marker, "w").close()
    for i in range(35): print(f"boot line {i}", file=sys.stderr)
    print("ImportError: DLL load failed while importing onnxruntime", file=sys.stderr)
    sys.stderr.flush(); sys.exit(3)
pending_import = None
for line in sys.stdin:
    req = json.loads(line); m = req["method"]; rid = req["id"]
    if m == "ping":
        if mode == "hang_ping": continue
        send({"id": rid, "result": {"version": "fake", "pid": os.getpid()}})
    elif m == "import":
        jid = req["params"].get("jobId")
        send({"event": "progress", "jobId": jid, "stage": "separate", "progress": 0.2})
        if mode == "crash_mid_job":
            for i in range(40): print(f"trace line {i}", file=sys.stderr)
            sys.stderr.flush(); os._exit(5)
        pending_import = (rid, jid)
    elif m == "cancel":
        if pending_import:
            send({"event": "progress", "jobId": pending_import[1], "stage": "error", "progress": 1})
            send({"id": pending_import[0], "error": {"message": "import cancelled", "code": "cancelled"}})
            pending_import = None
        send({"id": rid, "result": {"ok": True}})
"#;

    #[derive(Default)]
    struct TestSink {
        events: Mutex<Vec<Value>>,
        logs: Mutex<Vec<String>>,
    }
    impl Sink for TestSink {
        fn event(&self, v: Value) {
            self.events.lock().unwrap().push(v);
        }
        fn log(&self, line: &str) {
            self.logs.lock().unwrap().push(line.to_string());
        }
    }

    fn python() -> Option<PathBuf> {
        let path = std::env::var_os("PATH")?;
        for dir in std::env::split_paths(&path) {
            for name in ["python3", "python", "python3.exe", "python.exe"] {
                let p = dir.join(name);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
        None
    }

    struct Fake {
        dir: PathBuf,
        py: PathBuf,
    }

    impl Fake {
        fn new(tag: &str) -> Option<Fake> {
            let py = python()?;
            let dir = std::env::temp_dir().join(format!("karaokey-fake-{tag}-{}-{}", std::process::id(), now_secs()));
            std::fs::create_dir_all(&dir).ok()?;
            std::fs::write(dir.join("fake_sidecar.py"), FAKE).ok()?;
            Some(Fake { dir, py })
        }
        fn maker(&self, mode: &str) -> impl Fn() -> Res<Command> + Send + Sync {
            let (py, dir, mode) = (self.py.clone(), self.dir.clone(), mode.to_string());
            move || {
                let mut c = Command::new(&py);
                c.arg("-u").arg(dir.join("fake_sidecar.py")).env("FAKE_MODE", &mode).env("FAKE_MARKER", dir.join("marker"));
                Ok(c)
            }
        }
    }

    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap()
    }

    fn quick() -> Config {
        Config { watch_every: Duration::from_millis(50), spawn_grace: Duration::ZERO, ..Config::default() }
    }

    macro_rules! fake_or_skip {
        ($tag:expr) => {
            match Fake::new($tag) {
                Some(f) => f,
                None => {
                    eprintln!("python not found: skipping sidecar supervision test");
                    return;
                }
            }
        };
    }

    #[test]
    fn startup_crash_is_retried_once() {
        let fake = fake_or_skip!("startup");
        let sup = Supervisor::new(quick());
        let sink = Arc::new(TestSink::default());
        let s: Arc<dyn Sink> = sink.clone();
        let make = fake.maker("crash_once_at_start");
        let v = rt().block_on(sup.call(&make, s, "ping", json!({}))).expect("retried ping should succeed");
        assert_eq!(v["version"], "fake");
        assert_eq!(sup.start_count(), 2);
        let logs = sink.logs.lock().unwrap().join("\n");
        assert!(logs.contains("retrying `ping` once"), "{logs}");
        assert!(logs.contains("DLL load failed"));
        assert_eq!(sup.crash_history().len(), 1);
        sup.stop();
    }

    #[test]
    fn startup_crash_twice_reports_stderr_tail() {
        let fake = fake_or_skip!("always");
        let sup = Supervisor::new(quick());
        let s: Arc<dyn Sink> = Arc::new(TestSink::default());
        let make = fake.maker("crash_always");
        let e = rt().block_on(sup.call(&make, s, "ping", json!({}))).unwrap_err();
        assert!(e.contains("exit code 3") && e.contains("DLL load failed") && e.contains("automatic retry"), "{e}");
        // exactly the last 30 stderr lines: boot lines 6..34 + the error line
        assert!(e.contains("boot line 6\n") && !e.contains("boot line 5\n"), "{e}");
        assert_eq!(sup.start_count(), 2);
    }

    #[test]
    fn crash_mid_job_fails_with_tail_then_restarts() {
        let fake = fake_or_skip!("midjob");
        let sup = Supervisor::new(Config { startup_window: Duration::ZERO, ..quick() });
        let sink = Arc::new(TestSink::default());
        let s: Arc<dyn Sink> = sink.clone();
        let make = fake.maker("crash_mid_job");
        let rt = rt();
        let e = rt.block_on(sup.call(&make, s.clone(), "import", json!({"jobId": "j1"}))).unwrap_err();
        assert!(e.contains("stopped unexpectedly") && e.contains("exit code 5") && e.contains("`import`"), "{e}");
        assert!(e.contains("trace line 39") && e.contains("trace line 10\n") && !e.contains("trace line 9\n"), "{e}");
        assert_eq!(sup.start_count(), 1, "no automatic retry outside the start-up window");
        // the next call starts a fresh process
        let v = rt.block_on(sup.call(&make, s, "ping", json!({}))).unwrap();
        assert_eq!(v["version"], "fake");
        assert_eq!(sup.start_count(), 2);
        assert!(sink.events.lock().unwrap().iter().any(|e| e["stage"] == "separate"));
        sup.stop();
    }

    #[test]
    fn ping_times_out() {
        let fake = fake_or_skip!("hang");
        let sup = Supervisor::new(Config { timeout_override: Some(Duration::from_millis(400)), ..quick() });
        let s: Arc<dyn Sink> = Arc::new(TestSink::default());
        let make = fake.maker("hang_ping");
        let t0 = Instant::now();
        let e = rt().block_on(sup.call(&make, s, "ping", json!({}))).unwrap_err();
        assert!(e.contains("did not answer `ping`"), "{e}");
        assert!(t0.elapsed() < Duration::from_secs(5));
        assert!(sup.is_running(), "a slow answer is not a crash");
        sup.stop();
    }

    #[test]
    fn stuck_job_is_reported_and_can_be_cancelled() {
        let fake = fake_or_skip!("stuck");
        let sup = Arc::new(Supervisor::new(Config { stuck_after: Duration::from_millis(300), ..quick() }));
        let sink = Arc::new(TestSink::default());
        let s: Arc<dyn Sink> = sink.clone();
        let make: Arc<dyn Fn() -> Res<Command> + Send + Sync> = Arc::new(fake.maker("ok"));
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_time().build().unwrap();
        let (sup2, s2, make2) = (sup.clone(), s.clone(), make.clone());
        let job = rt.spawn(async move { sup2.call(&*make2, s2, "import", json!({"jobId": "slow"})).await });
        let t0 = Instant::now();
        loop {
            if sink.events.lock().unwrap().iter().any(|e| e["event"] == "stuck") {
                break;
            }
            assert!(t0.elapsed() < Duration::from_secs(10), "no stuck event");
            std::thread::sleep(Duration::from_millis(30));
        }
        let stuck = sink.events.lock().unwrap().iter().find(|e| e["event"] == "stuck").cloned().unwrap();
        assert_eq!(stuck["jobId"], "slow");
        assert_eq!(stuck["stage"], "separate");
        assert!(stuck["message"].as_str().unwrap().contains("stuck at \"separate\""));
        assert_eq!(sup.running_jobs().len(), 1);
        let ok = rt.block_on(sup.call(&*make, s, "cancel", json!({"jobId": "slow"}))).unwrap();
        assert_eq!(ok["ok"], true);
        let e = rt.block_on(job).unwrap().unwrap_err();
        assert!(e.contains("cancelled"));
        assert!(sink.events.lock().unwrap().iter().any(|e| e["event"] == "resumed"));
        assert!(sup.running_jobs().is_empty());
        sup.stop();
    }

    #[test]
    fn timeouts_per_method() {
        assert_eq!(method_timeout("ping"), Some(Duration::from_secs(20)));
        assert_eq!(method_timeout("import"), None);
        assert_eq!(method_timeout("download_models"), None);
        assert_eq!(method_timeout("self_test"), None);
        assert!(method_timeout("suno_info").is_some());
    }
}
