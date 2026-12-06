//! "Guests join from their phones": a tiny LAN HTTP + WebSocket server (plain HTTP, std threads,
//! `tungstenite` for WS framing, no TLS / no ring). Started on demand from the Party lobby.
//!
//! Serves the self-contained phone page (`public/guest.html`, embedded), a JSON API and `/ws`.
//! The host UI publishes a JSON snapshot (`guest_server_publish`) that phones read; phone actions
//! become Tauri events (`guest-join`, `guest-leave`, `guest-request`, `guest-reaction`, `guest-skip`).
//! See COMMANDS.md ("Guest server").

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, RwLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tungstenite::protocol::{Role, WebSocketConfig};
use tungstenite::{Message, WebSocket};

/// The phone page. The host build (`vite build`) also serves it at `/guest.html` for web/dev mode.
const PAGE: &str = include_str!("../../public/guest.html");
const PAGE_MARKER: &str = "<!--KARAOKEY:SERVER-->";

pub const DEFAULT_PORT: u16 = 7878;
pub const REACTIONS: [&str; 4] = ["clap", "heart", "fire", "laugh"];
const MAX_HEADER: usize = 16 * 1024;
const MAX_BODY: usize = 64 * 1024;
const MAX_WS_CLIENTS: usize = 96;
const REACTION_GAP: Duration = Duration::from_millis(200);

/// Event sink: (event name, payload). Tauri: `AppHandle::emit`; tests: a channel.
pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

#[derive(Default)]
struct Published {
    /// JSON sent to phones (cover paths replaced by `/cover/<n>` URLs)
    public: Value,
    /// pre-serialised `{"type":"state","state":...}`
    frame: String,
    covers: Vec<PathBuf>,
    song_ids: Vec<String>,
}

struct Guest {
    name: String,
    last_reaction: Option<Instant>,
}

struct Shared {
    published: RwLock<Published>,
    clients: Mutex<HashMap<u64, (Option<String>, mpsc::Sender<String>)>>,
    guests: Mutex<HashMap<String, Guest>>,
    stop: AtomicBool,
    next_id: AtomicU64,
    emit: Emit,
}

pub struct GuestServer {
    shared: Arc<Shared>,
    port: u16,
    thread: Option<JoinHandle<()>>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    /// `http://<lan-ip>:<port>/` for every LAN IPv4 address, best guess first
    pub urls: Vec<String>,
    pub port: u16,
}

impl GuestServer {
    /// Bind `0.0.0.0:<port>` (default 7878; if busy, the next 10 ports, then any free port).
    /// `Some(0)` = ephemeral port (tests).
    pub fn start(port: Option<u16>, emit: Emit) -> io::Result<Self> {
        let listener = bind(port.unwrap_or(DEFAULT_PORT))?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        let shared = Arc::new(Shared {
            published: RwLock::new(Published { frame: state_frame(&json!({})), public: json!({}), ..Default::default() }),
            clients: Mutex::new(HashMap::new()),
            guests: Mutex::new(HashMap::new()),
            stop: AtomicBool::new(false),
            next_id: AtomicU64::new(1),
            emit,
        });
        let sh = shared.clone();
        let thread = std::thread::Builder::new()
            .name("guest-server".into())
            .spawn(move || accept_loop(listener, sh))?;
        Ok(Self { shared, port, thread: Some(thread) })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn info(&self) -> ServerInfo {
        let mut urls: Vec<String> = lan_ipv4().iter().map(|ip| format!("http://{ip}:{}/", self.port)).collect();
        if urls.is_empty() {
            urls.push(format!("http://127.0.0.1:{}/", self.port));
        }
        ServerInfo { urls, port: self.port }
    }

    /// Replace the snapshot phones see and push it to every connected phone.
    pub fn publish(&self, state: Value) {
        self.shared.publish(state);
    }

    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for GuestServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn bind(port: u16) -> io::Result<TcpListener> {
    let any = Ipv4Addr::UNSPECIFIED;
    if port == 0 {
        return TcpListener::bind((any, 0));
    }
    let mut last = None;
    for p in port..port.saturating_add(11) {
        match TcpListener::bind((any, p)) {
            Ok(l) => return Ok(l),
            Err(e) => last = Some(e),
        }
    }
    TcpListener::bind((any, 0)).map_err(|e| last.unwrap_or(e))
}

/// LAN IPv4 addresses: private ranges first, the default-route interface first among those.
pub fn lan_ipv4() -> Vec<Ipv4Addr> {
    let mut out: Vec<Ipv4Addr> = Vec::new();
    if let Ok(ifs) = if_addrs::get_if_addrs() {
        for i in ifs {
            if let IpAddr::V4(ip) = i.ip() {
                if !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() && !out.contains(&ip) {
                    out.push(ip);
                }
            }
        }
    }
    // the address the OS would use to reach the internet (no packet is sent for UDP connect)
    let primary = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .and_then(|s| s.connect((Ipv4Addr::new(192, 0, 2, 1), 80)).map(|_| s))
        .and_then(|s| s.local_addr())
        .ok()
        .and_then(|a| match a.ip() {
            IpAddr::V4(ip) if !ip.is_unspecified() && !ip.is_loopback() => Some(ip),
            _ => None,
        });
    if let Some(p) = primary {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    let rank = |ip: &Ipv4Addr| -> u8 {
        let o = ip.octets();
        let private = ip.is_private();
        let virt = o[0] == 172 && (17..=31).contains(&o[1]); // docker / WSL / Hyper-V switches
        match (Some(*ip) == primary, private, virt) {
            (true, _, _) => 0,
            (_, true, false) if o[0] == 192 => 1,
            (_, true, false) => 2,
            (_, true, true) => 4,
            _ => 3,
        }
    };
    out.sort_by_key(|ip| rank(ip));
    out
}

fn state_frame(state: &Value) -> String {
    json!({ "type": "state", "state": state }).to_string()
}

impl Shared {
    fn publish(&self, mut state: Value) {
        let mut covers = Vec::new();
        let mut song_ids = Vec::new();
        if let Some(songs) = state.get_mut("songs").and_then(Value::as_array_mut) {
            for s in songs.iter_mut() {
                let Some(obj) = s.as_object_mut() else { continue };
                if let Some(id) = obj.get("id").and_then(Value::as_str) {
                    song_ids.push(id.to_string());
                }
                if let Some(Value::String(p)) = obj.remove("coverPath") {
                    if !p.is_empty() {
                        let n = covers.len();
                        covers.push(PathBuf::from(&p));
                        obj.insert("cover".into(), Value::String(format!("/cover/{n}?k={:x}", fnv(&p))));
                    }
                }
            }
        }
        if let Some(obj) = state.as_object_mut() {
            obj.insert("guests".into(), json!(self.guests.lock().map(|g| g.len()).unwrap_or(0)));
        }
        let frame = state_frame(&state);
        if let Ok(mut p) = self.published.write() {
            *p = Published { public: state, frame: frame.clone(), covers, song_ids };
        }
        self.broadcast(&frame);
    }

    fn broadcast(&self, frame: &str) {
        if let Ok(mut c) = self.clients.lock() {
            c.retain(|_, (_, tx)| tx.send(frame.to_string()).is_ok());
        }
    }

    fn emit(&self, name: &str, payload: Value) {
        (self.emit)(name, payload);
    }

    fn guest_name(&self, id: &str) -> Option<String> {
        self.guests.lock().ok()?.get(id).map(|g| g.name.clone())
    }

    /// Register (or rename) a guest. Returns the guest id.
    fn join(&self, guest_id: Option<&str>, name: &str) -> Result<(String, String), String> {
        let name = clean_name(name).ok_or("Tell us your name")?;
        let id = guest_id.filter(|g| valid_id(g)).map(str::to_string).unwrap_or_else(|| self.new_guest_id());
        if let Ok(mut g) = self.guests.lock() {
            g.entry(id.clone())
                .and_modify(|x| x.name = name.clone())
                .or_insert(Guest { name: name.clone(), last_reaction: None });
        }
        self.emit("guest-join", json!({ "guestId": id, "name": name }));
        Ok((id, name))
    }

    fn new_guest_id(&self) -> String {
        let n = self.next_id.fetch_add(1, Ordering::SeqCst);
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        format!("g{:x}{:x}", n, fnv(&t.to_string()) & 0xffff_ffff)
    }

    /// One phone action (HTTP POST /api/<kind> or WS `{type: kind, ...}`). Returns the reply object.
    fn action(&self, kind: &str, msg: &Value) -> Result<Value, String> {
        let guest_id = msg.get("guestId").and_then(Value::as_str);
        let name_in = msg.get("name").and_then(Value::as_str);
        if kind == "join" {
            let (id, name) = self.join(guest_id, name_in.unwrap_or(""))?;
            return Ok(json!({ "ok": true, "guestId": id, "name": name }));
        }
        // every other action needs a known guest; a known name lets a phone re-join silently
        let gid = guest_id.filter(|g| valid_id(g)).ok_or("Join first")?.to_string();
        let name = match self.guest_name(&gid) {
            Some(n) => n,
            None => self.join(Some(&gid), name_in.ok_or("Join first")?)?.1,
        };
        match kind {
            "request" => {
                let song_id = msg.get("songId").and_then(Value::as_str).ok_or("Which song?")?;
                let known = self.published.read().map(|p| p.song_ids.iter().any(|s| s == song_id)).unwrap_or(false);
                if !known {
                    return Err("That song is not in the library".into());
                }
                let request_id = format!("r{:x}", self.next_id.fetch_add(1, Ordering::SeqCst));
                self.emit(
                    "guest-request",
                    json!({ "guestId": gid, "name": name, "songId": song_id, "requestId": request_id }),
                );
                Ok(json!({ "ok": true, "requestId": request_id }))
            }
            "reaction" => {
                let r = msg.get("kind").and_then(Value::as_str).ok_or("Which reaction?")?;
                if !REACTIONS.contains(&r) {
                    return Err("Unknown reaction".into());
                }
                let now = Instant::now();
                let allowed = self
                    .guests
                    .lock()
                    .map(|mut g| match g.get_mut(&gid) {
                        Some(x) if x.last_reaction.is_some_and(|t| now.duration_since(t) < REACTION_GAP) => false,
                        Some(x) => {
                            x.last_reaction = Some(now);
                            true
                        }
                        None => true,
                    })
                    .unwrap_or(true);
                if allowed {
                    self.emit("guest-reaction", json!({ "guestId": gid, "name": name, "kind": r }));
                }
                Ok(json!({ "ok": true, "throttled": !allowed }))
            }
            "skip" => {
                self.emit("guest-skip", json!({ "guestId": gid, "name": name }));
                Ok(json!({ "ok": true }))
            }
            _ => Err("Unknown action".into()),
        }
    }
}

fn fnv(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

fn valid_id(s: &str) -> bool {
    (3..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Trim, drop control chars, collapse spaces, max 20 chars (the lobby's singer name limit).
pub fn clean_name(s: &str) -> Option<String> {
    let cleaned: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let out: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(20).collect();
    let out = out.trim().to_string();
    (!out.is_empty()).then_some(out)
}

// ---------------------------------------------------------------- connections

fn accept_loop(listener: TcpListener, shared: Arc<Shared>) {
    while !shared.stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, peer)) => {
                let sh = shared.clone();
                let _ = std::thread::Builder::new().name("guest-conn".into()).spawn(move || {
                    let _ = handle_conn(stream, peer, sh);
                });
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(25)),
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

struct Req {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn read_request(stream: &mut TcpStream) -> io::Result<Option<Req>> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(i) = find(&buf, b"\r\n\r\n") {
            break i;
        }
        if buf.len() > MAX_HEADER {
            return Ok(None);
        }
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("").to_string();
    let path = first.next().unwrap_or("/").to_string();
    let mut headers = HashMap::new();
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    if len > MAX_BODY {
        return Ok(None);
    }
    let mut body = buf[head_end + 4..].to_vec();
    while body.len() < len {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(len);
    Ok(Some(Req { method, path, headers, body }))
}

fn find(h: &[u8], n: &[u8]) -> Option<usize> {
    h.windows(n.len()).position(|w| w == n)
}

fn respond(stream: &mut TcpStream, status: &str, ctype: &str, extra: &str, body: &[u8]) -> io::Result<()> {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n{extra}\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn respond_json(stream: &mut TcpStream, status: &str, v: &Value) -> io::Result<()> {
    respond(stream, status, "application/json; charset=utf-8", "Cache-Control: no-store\r\n", v.to_string().as_bytes())
}

fn handle_conn(mut stream: TcpStream, _peer: SocketAddr, shared: Arc<Shared>) -> io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.set_nodelay(true).ok();
    let Some(req) = read_request(&mut stream)? else {
        return respond(&mut stream, "400 Bad Request", "text/plain", "", b"bad request");
    };
    let (path, _query) = req.path.split_once('?').unwrap_or((req.path.as_str(), ""));
    let path = path.to_string();
    let is_ws = req.headers.get("upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    match (req.method.as_str(), path.as_str()) {
        ("GET", "/ws") if is_ws => ws_session(stream, &req, shared),
        ("GET" | "HEAD", "/" | "/guest" | "/guest.html" | "/index.html") => {
            let page = PAGE.replacen(PAGE_MARKER, "<script>window.KARAOKEY_SERVER=1</script>", 1);
            respond(&mut stream, "200 OK", "text/html; charset=utf-8", "Cache-Control: no-cache\r\n", page.as_bytes())
        }
        ("GET", "/api/state") => {
            let body = shared.published.read().map(|p| p.public.to_string()).unwrap_or_else(|_| "{}".into());
            respond(&mut stream, "200 OK", "application/json; charset=utf-8", "Cache-Control: no-store\r\n", body.as_bytes())
        }
        ("GET", "/api/ping") => respond_json(&mut stream, "200 OK", &json!({ "ok": true, "app": "karaokey" })),
        ("POST", p) if p.starts_with("/api/") => {
            let kind = &p[5..];
            let msg: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
            if !msg.is_object() {
                return respond_json(&mut stream, "400 Bad Request", &json!({ "ok": false, "error": "JSON body expected" }));
            }
            match shared.action(kind, &msg) {
                Ok(v) => respond_json(&mut stream, "200 OK", &v),
                Err(e) => respond_json(&mut stream, "400 Bad Request", &json!({ "ok": false, "error": e })),
            }
        }
        ("GET", p) if p.starts_with("/cover/") => {
            let file = p[7..].parse::<usize>().ok().and_then(|n| shared.published.read().ok()?.covers.get(n).cloned());
            match file.and_then(|f| std::fs::read(&f).ok().map(|b| (f, b))) {
                Some((f, bytes)) => {
                    let ext = f.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
                    let ctype = match ext.as_str() {
                        "png" => "image/png",
                        "webp" => "image/webp",
                        "gif" => "image/gif",
                        _ => "image/jpeg",
                    };
                    respond(&mut stream, "200 OK", ctype, "Cache-Control: max-age=3600\r\n", &bytes)
                }
                None => respond(&mut stream, "404 Not Found", "text/plain", "", b"no cover"),
            }
        }
        ("GET", "/favicon.ico") => respond(&mut stream, "204 No Content", "text/plain", "", b""),
        _ => respond(&mut stream, "404 Not Found", "text/plain", "", b"not found"),
    }
}

fn ws_session(mut stream: TcpStream, req: &Req, shared: Arc<Shared>) -> io::Result<()> {
    let Some(key) = req.headers.get("sec-websocket-key") else {
        return respond(&mut stream, "400 Bad Request", "text/plain", "", b"missing key");
    };
    if shared.clients.lock().map(|c| c.len()).unwrap_or(0) >= MAX_WS_CLIENTS {
        return respond(&mut stream, "503 Service Unavailable", "text/plain", "", b"party is full");
    }
    let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
    stream.write_all(
        format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n")
            .as_bytes(),
    )?;
    stream.flush()?;
    stream.set_read_timeout(Some(Duration::from_millis(60)))?;
    let cfg = WebSocketConfig::default().max_message_size(Some(MAX_BODY)).max_frame_size(Some(MAX_BODY));
    let mut ws = WebSocket::from_raw_socket(stream, Role::Server, Some(cfg));
    let (tx, rx) = mpsc::channel::<String>();
    let conn = shared.next_id.fetch_add(1, Ordering::SeqCst);
    if let Ok(mut c) = shared.clients.lock() {
        c.insert(conn, (None, tx));
    }
    // current snapshot right away
    let first = shared.published.read().map(|p| p.frame.clone()).unwrap_or_default();
    let _ = ws.send(Message::text(first));
    let mut guest: Option<String> = None;
    let mut last_ping = Instant::now();
    'outer: loop {
        if shared.stop.load(Ordering::SeqCst) {
            let _ = ws.close(None);
            let _ = ws.flush();
            break;
        }
        match ws.read() {
            Ok(Message::Text(t)) => {
                let msg: Value = serde_json::from_str(t.as_str()).unwrap_or(Value::Null);
                let kind = msg.get("type").and_then(Value::as_str).unwrap_or("").to_string();
                let mut msg = msg;
                if let (Some(g), Some(obj)) = (&guest, msg.as_object_mut()) {
                    obj.entry("guestId").or_insert_with(|| Value::String(g.clone()));
                }
                let reply = match shared.action(&kind, &msg) {
                    Ok(mut v) => {
                        if kind == "join" {
                            guest = v.get("guestId").and_then(Value::as_str).map(str::to_string);
                            if let Ok(mut c) = shared.clients.lock() {
                                if let Some(e) = c.get_mut(&conn) {
                                    e.0 = guest.clone();
                                }
                            }
                        }
                        v["type"] = json!("ack");
                        v["for"] = json!(kind);
                        v
                    }
                    Err(e) => json!({ "type": "ack", "for": kind, "ok": false, "error": e }),
                };
                let mut reply = reply;
                if let Some(rid) = msg.get("rid") {
                    reply["rid"] = rid.clone();
                }
                if ws.send(Message::text(reply.to_string())).is_err() {
                    break;
                }
            }
            Ok(Message::Close(_)) => {}
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {}
            Err(_) => break,
        }
        while let Ok(frame) = rx.try_recv() {
            if ws.send(Message::text(frame)).is_err() {
                break 'outer;
            }
        }
        if last_ping.elapsed() > Duration::from_secs(20) {
            last_ping = Instant::now();
            if ws.send(Message::Ping(Vec::new().into())).is_err() {
                break;
            }
        }
    }
    let remaining = shared.clients.lock().map(|mut c| {
        c.remove(&conn);
        guest.as_ref().map(|g| c.values().filter(|(x, _)| x.as_ref() == Some(g)).count()).unwrap_or(1)
    });
    if let (Some(g), Ok(0)) = (guest, remaining) {
        let name = shared.guest_name(&g).unwrap_or_default();
        shared.emit("guest-leave", json!({ "guestId": g, "name": name }));
    }
    Ok(())
}

// ---------------------------------------------------------------- Tauri commands

#[derive(Default)]
pub struct GuestState(pub Mutex<Option<GuestServer>>);

impl GuestState {
    pub fn stop(&self) {
        if let Ok(mut s) = self.0.lock() {
            if let Some(srv) = s.take() {
                srv.stop();
            }
        }
    }
}

#[tauri::command]
pub fn guest_server_start(app: tauri::AppHandle, state: tauri::State<GuestState>, port: Option<u16>) -> Result<ServerInfo, String> {
    use tauri::Emitter;
    let mut slot = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(srv) = slot.as_ref() {
        if port.is_none() || port == Some(srv.port()) {
            return Ok(srv.info());
        }
    }
    if let Some(old) = slot.take() {
        old.stop();
    }
    let emit: Emit = Arc::new(move |name: &str, payload: Value| {
        let _ = app.emit(name, payload);
    });
    let srv = GuestServer::start(port, emit).map_err(|e| format!("Could not open the guest server: {e}"))?;
    let info = srv.info();
    *slot = Some(srv);
    Ok(info)
}

#[tauri::command]
pub fn guest_server_stop(state: tauri::State<GuestState>) {
    state.stop();
}

#[tauri::command]
pub fn guest_server_status(state: tauri::State<GuestState>) -> Option<ServerInfo> {
    state.0.lock().ok()?.as_ref().map(GuestServer::info)
}

/// `state` = the snapshot phones see (object; see COMMANDS.md). Songs may carry `coverPath` (absolute
/// path) which is served as `/cover/<n>` and never exposed.
#[tauri::command]
pub fn guest_server_publish(state: tauri::State<GuestState>, value: Value) -> Result<(), String> {
    let v = match value {
        Value::String(s) => serde_json::from_str(&s).map_err(|e| e.to_string())?,
        v => v,
    };
    if !v.is_object() {
        return Err("state must be a JSON object".into());
    }
    if let Some(srv) = state.0.lock().map_err(|e| e.to_string())?.as_ref() {
        srv.publish(v);
    }
    Ok(())
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::Receiver;

    fn server() -> (GuestServer, Receiver<(String, Value)>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let emit: Emit = Arc::new(move |n: &str, v: Value| {
            let _ = tx.lock().unwrap().send((n.to_string(), v));
        });
        let srv = GuestServer::start(Some(0), emit).expect("start");
        (srv, rx)
    }

    fn http(port: u16, method: &str, path: &str, body: Option<&Value>) -> (u16, Vec<u8>) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let b = body.map(|v| v.to_string()).unwrap_or_default();
        write!(s, "{method} {path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{b}", b.len()).unwrap();
        let mut out = Vec::new();
        s.read_to_end(&mut out).unwrap();
        let i = find(&out, b"\r\n\r\n").unwrap();
        let status: u16 = String::from_utf8_lossy(&out[9..12]).parse().unwrap();
        (status, out[i + 4..].to_vec())
    }

    fn next_event(rx: &Receiver<(String, Value)>, name: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok((n, v)) = rx.recv_timeout(Duration::from_millis(200)) {
                if n == name {
                    return v;
                }
            }
        }
        panic!("no {name} event");
    }

    fn sample_state(cover: &str) -> Value {
        json!({
            "v": 1,
            "approvals": false,
            "songs": [
                { "id": "Ada - Song", "title": "Song", "artist": "Ada", "coverPath": cover },
                { "id": "Bob - Tune", "title": "Tune", "artist": "Bob" }
            ],
            "queue": [],
            "pending": []
        })
    }

    #[test]
    fn serves_page_state_and_covers() {
        let (srv, _rx) = server();
        let port = srv.port();
        let (st, page) = http(port, "GET", "/", None);
        assert_eq!(st, 200);
        let page = String::from_utf8(page).unwrap();
        assert!(page.contains("window.KARAOKEY_SERVER=1"));
        assert!(!page.contains(PAGE_MARKER));

        let dir = std::env::temp_dir().join(format!("karaokey-guest-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let cover = dir.join("cover.jpg");
        std::fs::write(&cover, b"\xff\xd8fakejpeg").unwrap();
        srv.publish(sample_state(cover.to_str().unwrap()));

        let (st, body) = http(port, "GET", "/api/state", None);
        assert_eq!(st, 200);
        let v: Value = serde_json::from_slice(&body).unwrap();
        let s0 = &v["songs"][0];
        assert!(s0.get("coverPath").is_none(), "absolute paths never reach phones");
        let url = s0["cover"].as_str().unwrap();
        assert!(url.starts_with("/cover/0"));
        assert!(v["songs"][1].get("cover").is_none());
        let (st, img) = http(port, "GET", url, None);
        assert_eq!(st, 200);
        assert_eq!(img, b"\xff\xd8fakejpeg");
        assert_eq!(http(port, "GET", "/cover/7", None).0, 404);
        assert_eq!(http(port, "GET", "/cover/..%2f..%2fetc", None).0, 404);
        assert_eq!(http(port, "GET", "/nope", None).0, 404);
        let _ = std::fs::remove_dir_all(&dir);
        srv.stop();
    }

    #[test]
    fn http_join_request_reaction_skip() {
        let (srv, rx) = server();
        let port = srv.port();
        srv.publish(sample_state(""));
        let (st, body) = http(port, "POST", "/api/join", Some(&json!({ "name": "  Zoë \u{7}  K  " })));
        assert_eq!(st, 200);
        let v: Value = serde_json::from_slice(&body).unwrap();
        let gid = v["guestId"].as_str().unwrap().to_string();
        assert_eq!(v["name"], "Zoë K");
        let j = next_event(&rx, "guest-join");
        assert_eq!(j["name"], "Zoë K");

        let (st, body) = http(port, "POST", "/api/request", Some(&json!({ "guestId": gid, "songId": "Bob - Tune" })));
        assert_eq!(st, 200, "{}", String::from_utf8_lossy(&body));
        let r = next_event(&rx, "guest-request");
        assert_eq!(r["songId"], "Bob - Tune");
        assert_eq!(r["name"], "Zoë K");
        assert!(r["requestId"].as_str().unwrap().starts_with('r'));

        // unknown song / unknown guest / bad reaction are rejected
        assert_eq!(http(port, "POST", "/api/request", Some(&json!({ "guestId": gid, "songId": "nope" }))).0, 400);
        assert_eq!(http(port, "POST", "/api/request", Some(&json!({ "guestId": "unknown1", "songId": "Bob - Tune" }))).0, 400);
        assert_eq!(http(port, "POST", "/api/reaction", Some(&json!({ "guestId": gid, "kind": "bomb" }))).0, 400);
        assert_eq!(http(port, "POST", "/api/join", Some(&json!({ "name": "   " }))).0, 400);

        assert_eq!(http(port, "POST", "/api/reaction", Some(&json!({ "guestId": gid, "kind": "fire" }))).0, 200);
        assert_eq!(next_event(&rx, "guest-reaction")["kind"], "fire");
        assert_eq!(http(port, "POST", "/api/skip", Some(&json!({ "guestId": gid }))).0, 200);
        assert_eq!(next_event(&rx, "guest-skip")["guestId"], gid.as_str());
        srv.stop();
    }

    #[test]
    fn websocket_round_trip() {
        let (srv, rx) = server();
        let port = srv.port();
        srv.publish(sample_state(""));
        let (mut ws, _) = tungstenite::connect(format!("ws://127.0.0.1:{port}/ws")).expect("ws connect");
        let mut read_json = |ws: &mut WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>| -> Value {
            loop {
                match ws.read().expect("ws read") {
                    Message::Text(t) => return serde_json::from_str(t.as_str()).unwrap(),
                    _ => continue,
                }
            }
        };
        // snapshot on connect
        let first = read_json(&mut ws);
        assert_eq!(first["type"], "state");
        assert_eq!(first["state"]["songs"][1]["title"], "Tune");

        ws.send(Message::text(json!({ "type": "join", "name": "Ada", "rid": 1 }).to_string())).unwrap();
        let ack = read_json(&mut ws);
        assert_eq!(ack["type"], "ack");
        assert_eq!(ack["for"], "join");
        assert_eq!(ack["rid"], 1);
        assert_eq!(next_event(&rx, "guest-join")["name"], "Ada");

        // guestId is remembered for the connection
        ws.send(Message::text(json!({ "type": "request", "songId": "Ada - Song" }).to_string())).unwrap();
        let ack = read_json(&mut ws);
        assert_eq!(ack["ok"], true, "{ack}");
        assert_eq!(next_event(&rx, "guest-request")["songId"], "Ada - Song");

        ws.send(Message::text(json!({ "type": "reaction", "kind": "heart" }).to_string())).unwrap();
        assert_eq!(read_json(&mut ws)["ok"], true);
        assert_eq!(next_event(&rx, "guest-reaction")["kind"], "heart");
        // rapid repeat is throttled, not an error
        ws.send(Message::text(json!({ "type": "reaction", "kind": "heart" }).to_string())).unwrap();
        assert_eq!(read_json(&mut ws)["throttled"], true);

        // host publish reaches the phone
        let mut st = sample_state("");
        st["now"] = json!({ "songId": "Ada - Song", "title": "Song", "artist": "Ada", "singers": ["Ada"] });
        srv.publish(st);
        let pushed = read_json(&mut ws);
        assert_eq!(pushed["type"], "state");
        assert_eq!(pushed["state"]["now"]["title"], "Song");
        assert_eq!(pushed["state"]["guests"], 1);

        ws.close(None).unwrap();
        let _ = ws.flush();
        assert_eq!(next_event(&rx, "guest-leave")["name"], "Ada");
        srv.stop();
    }

    #[test]
    fn stop_frees_the_port() {
        let (srv, _rx) = server();
        let port = srv.port();
        srv.stop();
        std::thread::sleep(Duration::from_millis(50));
        TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).expect("port is free after stop");
    }

    /// Manual check of the real phone page against the real server:
    /// `KARAOKEY_GUEST_DEMO_SECS=60 cargo test guests::tests::demo_server -- --ignored --nocapture`
    /// then open http://127.0.0.1:7979/ (events are printed).
    #[test]
    #[ignore]
    fn demo_server() {
        let secs: u64 = std::env::var("KARAOKEY_GUEST_DEMO_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(30);
        let emit: Emit = Arc::new(|n: &str, v: Value| println!("EVENT {n} {v}"));
        let srv = GuestServer::start(Some(7979), emit).expect("start");
        println!("LISTENING {:?}", srv.info());
        let mut st = sample_state("");
        st["now"] = json!({ "id": "q0", "songId": "Ada - Song", "title": "Song", "artist": "Ada", "singers": ["Ada"] });
        st["queue"] = json!([{ "id": "q1", "songId": "Bob - Tune", "title": "Tune", "artist": "Bob", "singers": ["Bob"], "requestedBy": "Bob" }]);
        srv.publish(st);
        std::thread::sleep(Duration::from_secs(secs));
        srv.stop();
    }

    #[test]
    fn names_are_cleaned() {
        assert_eq!(clean_name("  a\tb  "), Some("a b".into()));
        assert_eq!(clean_name("\u{1}\u{2}"), None);
        assert_eq!(clean_name(&"x".repeat(50)).unwrap().len(), 20);
        assert!(valid_id("g1a2b3"));
        assert!(!valid_id("../x"));
    }
}
