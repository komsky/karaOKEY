//! "Guests join from their phones": a tiny LAN HTTP + WebSocket server (std threads, `tungstenite`
//! for WS framing). Started on demand from the Party lobby.
//!
//! Serves the self-contained phone page (`public/guest.html`, embedded), a JSON API and `/ws`.
//! The host UI publishes a JSON snapshot (`guest_server_publish`) that phones read; phone actions
//! become Tauri events (`guest-join`, `guest-leave`, `guest-request`, `guest-reaction`, `guest-skip`).
//!
//! "Phone as a mic": a second, HTTPS listener (self-signed cert, see `tls.rs`; `getUserMedia` needs a
//! secure context) serves `public/mic.html` at `/mic` and the same `/ws` over WSS. The phone detects
//! pitch itself and streams `mic-frames` batches; the server relays them (and clock-sync pongs) to the
//! host as `phone-mic` events, and `guest_mic_send` relays host messages (pings) back to one phone.
//!
//! "Sing along on phones": the host streams the song being sung (`guest_server_sing`): `sing-song` (title,
//! lines with syllable timing; sent once per song), `sing-pos` (song position ~2/s, stamped here with the
//! server clock `ts`) and `sing-end`. Phones opt in with `{type:"sing-sub"}` (they get the current song +
//! position right away) and sync their clock with `{type:"time-ping", t0}` -> `{type:"time-pong", t0, ts}`.
//! See COMMANDS.md ("Guest server").

use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, TcpListener, TcpStream, UdpSocket};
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
/// The phone mic page (HTTPS only). Web/dev mode serves it at `/mic.html`.
const MIC_PAGE: &str = include_str!("../../public/mic.html");
const PAGE_MARKER: &str = "<!--KARAOKEY:SERVER-->";

pub const DEFAULT_PORT: u16 = 7878;
/// Max frames in one `mic-frames` batch (phones send ~3 per batch at ~15 batches/s).
const MAX_MIC_FRAMES: usize = 128;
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

/// The song phones sing along to (pre-serialised frames, replayed to new subscribers).
#[derive(Default)]
struct Sing {
    song: Option<String>,
    pos: Option<String>,
    key: Option<String>,
}

struct Guest {
    name: String,
    last_reaction: Option<Instant>,
}

struct Shared {
    published: RwLock<Published>,
    clients: Mutex<HashMap<u64, (Option<String>, mpsc::Sender<String>)>>,
    guests: Mutex<HashMap<String, Guest>>,
    /// phone mics: phoneId -> (connection id, that socket's outbox)
    phones: Mutex<HashMap<String, (u64, mpsc::Sender<String>)>>,
    /// the HTTPS port (`/mic` redirects there), when TLS is on
    https_port: Option<u16>,
    /// sing-along: current song + last position, and the sockets that asked for them (`sing-sub`)
    sing: RwLock<Sing>,
    sing_subs: Mutex<HashSet<u64>>,
    /// zero of the server clock (`ts` in `sing-pos` / `time-pong`, milliseconds)
    epoch: Instant,
    stop: AtomicBool,
    next_id: AtomicU64,
    emit: Emit,
}

pub struct GuestServer {
    shared: Arc<Shared>,
    port: u16,
    threads: Vec<JoinHandle<()>>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    /// `http://<lan-ip>:<port>/` for every LAN IPv4 address, best guess first
    pub urls: Vec<String>,
    pub port: u16,
    /// `https://<lan-ip>:<https port>/mic` (phone as a mic), empty without TLS
    pub mic_urls: Vec<String>,
    pub https_port: Option<u16>,
}

/// Optional HTTPS listener for the phone mic page.
pub struct HttpsOptions {
    /// first port to try (default: HTTP port + 1; `0` = ephemeral)
    pub port: Option<u16>,
    pub config: Arc<rustls::ServerConfig>,
}

impl GuestServer {
    /// Bind `0.0.0.0:<port>` (default 7878; if busy, the next 10 ports, then any free port).
    /// `Some(0)` = ephemeral port (tests).
    #[cfg_attr(not(test), allow(dead_code))] // plain HTTP only (tests); the app uses start_with
    pub fn start(port: Option<u16>, emit: Emit) -> io::Result<Self> {
        Self::start_with(port, None, emit)
    }

    /// HTTP on `port` plus, with `https`, a TLS listener for the phone mic page (`/mic`, WSS `/ws`).
    pub fn start_with(port: Option<u16>, https: Option<HttpsOptions>, emit: Emit) -> io::Result<Self> {
        let listener = bind(port.unwrap_or(DEFAULT_PORT))?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        let tls = match https {
            Some(h) => {
                let first = h.port.unwrap_or(if port == 0 { 0 } else { port.saturating_add(1) });
                let l = if first == 0 { bind(0)? } else { bind_avoiding(first, port)? };
                l.set_nonblocking(true)?;
                Some((l, h.config))
            }
            None => None,
        };
        let https_port = match &tls {
            Some((l, _)) => Some(l.local_addr()?.port()),
            None => None,
        };
        let shared = Arc::new(Shared {
            published: RwLock::new(Published { frame: state_frame(&json!({})), public: json!({}), ..Default::default() }),
            clients: Mutex::new(HashMap::new()),
            guests: Mutex::new(HashMap::new()),
            phones: Mutex::new(HashMap::new()),
            https_port,
            sing: RwLock::new(Sing::default()),
            sing_subs: Mutex::new(HashSet::new()),
            epoch: Instant::now(),
            stop: AtomicBool::new(false),
            next_id: AtomicU64::new(1),
            emit,
        });
        let sh = shared.clone();
        let mut threads = vec![std::thread::Builder::new()
            .name("guest-server".into())
            .spawn(move || accept_loop(listener, sh, None))?];
        if let Some((l, cfg)) = tls {
            let sh = shared.clone();
            threads.push(std::thread::Builder::new().name("guest-server-tls".into()).spawn(move || accept_loop(l, sh, Some(cfg)))?);
        }
        Ok(Self { shared, port, threads })
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn https_port(&self) -> Option<u16> {
        self.shared.https_port
    }

    /// Send one JSON message to a phone mic (by phoneId). false = that phone is not connected.
    pub fn mic_send(&self, phone_id: &str, msg: &Value) -> bool {
        self.shared.mic_send(phone_id, msg)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn info(&self) -> ServerInfo {
        let mut urls: Vec<String> = lan_ipv4().iter().map(|ip| format!("http://{ip}:{}/", self.port)).collect();
        if urls.is_empty() {
            urls.push(format!("http://127.0.0.1:{}/", self.port));
        }
        let mic_urls = match self.shared.https_port {
            Some(hp) => urls.iter().map(|u| https_url(u, hp)).collect(),
            None => Vec::new(),
        };
        ServerInfo { urls, port: self.port, mic_urls, https_port: self.shared.https_port }
    }

    /// Replace the snapshot phones see and push it to every connected phone.
    pub fn publish(&self, state: Value) {
        self.shared.publish(state);
    }

    /// Sing along: relay a host message (`sing-song` | `sing-pos` | `sing-end`) to subscribed phones.
    pub fn sing(&self, msg: Value) -> Result<(), String> {
        self.shared.sing(msg)
    }

    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        for t in self.threads.drain(..) {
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

/// Bind `first..first+10` (skipping `avoid`), then any free port.
fn bind_avoiding(first: u16, avoid: u16) -> io::Result<TcpListener> {
    let any = Ipv4Addr::UNSPECIFIED;
    for p in first..first.saturating_add(11) {
        if p == avoid {
            continue;
        }
        if let Ok(l) = TcpListener::bind((any, p)) {
            return Ok(l);
        }
    }
    TcpListener::bind((any, 0))
}

/// `http://1.2.3.4:7878/` -> `https://1.2.3.4:<hp>/mic`
fn https_url(http_url: &str, hp: u16) -> String {
    let host = http_url.trim_start_matches("http://").split('/').next().unwrap_or("");
    format!("https://{}:{hp}/mic", strip_port(host))
}

/// `host:port` -> `host` (IPv6 `[::1]:80` -> `[::1]`).
fn strip_port(host: &str) -> &str {
    match host.rfind(':') {
        Some(i) if !host[i + 1..].is_empty() && host[i + 1..].bytes().all(|b| b.is_ascii_digit()) && !host.ends_with(']') => &host[..i],
        _ => host,
    }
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

    /// Server clock in milliseconds (monotonic, since the server started).
    fn now_ms(&self) -> f64 {
        (self.epoch.elapsed().as_secs_f64() * 1_000_000.0).round() / 1000.0
    }

    /// Host -> phones sing-along message. `sing-song` replaces the song (and forgets the position),
    /// `sing-pos` is stamped with the server clock (`ts`), `sing-end` clears both.
    fn sing(&self, mut msg: Value) -> Result<(), String> {
        let kind = msg.get("type").and_then(Value::as_str).unwrap_or("").to_string();
        let key = msg.get("key").and_then(Value::as_str).map(str::to_string);
        let frame = {
            let Ok(mut s) = self.sing.write() else { return Err("lock".into()) };
            match kind.as_str() {
                "sing-song" => {
                    let key = key.ok_or("sing-song needs a key")?;
                    if !msg.get("lines").is_some_and(Value::is_array) && !msg.get("tracks").is_some_and(Value::is_array) {
                        return Err("sing-song needs tracks".into());
                    }
                    let f = msg.to_string();
                    *s = Sing { song: Some(f.clone()), pos: None, key: Some(key) };
                    f
                }
                "sing-pos" => {
                    if key.is_none() || key != s.key {
                        return Ok(()); // a position for a song phones do not have: drop it
                    }
                    let pos = msg.get("pos").and_then(Value::as_f64).filter(|v| v.is_finite()).ok_or("sing-pos needs pos")?;
                    msg["pos"] = json!(pos);
                    msg["ts"] = json!(self.now_ms());
                    let f = msg.to_string();
                    s.pos = Some(f.clone());
                    f
                }
                "sing-end" => {
                    *s = Sing::default();
                    json!({ "type": "sing-end", "key": key }).to_string()
                }
                _ => return Err("unknown sing message".into()),
            }
        };
        self.broadcast_sing(&frame);
        Ok(())
    }

    fn broadcast_sing(&self, frame: &str) {
        let subs: HashSet<u64> = self.sing_subs.lock().map(|s| s.clone()).unwrap_or_default();
        if subs.is_empty() {
            return;
        }
        if let Ok(c) = self.clients.lock() {
            for (id, (_, tx)) in c.iter() {
                if subs.contains(id) {
                    let _ = tx.send(frame.to_string());
                }
            }
        }
    }

    /// A phone subscribed to the sing-along: the current song and position, if any.
    fn sing_subscribe(&self, conn: u64) -> Vec<String> {
        if let Ok(mut s) = self.sing_subs.lock() {
            s.insert(conn);
        }
        let Ok(s) = self.sing.read() else { return Vec::new() };
        match &s.song {
            Some(song) => std::iter::once(song.clone()).chain(s.pos.clone()).collect(),
            None => vec![json!({ "type": "sing-end" }).to_string()],
        }
    }

    fn mic_send(&self, phone_id: &str, msg: &Value) -> bool {
        let Ok(mut p) = self.phones.lock() else { return false };
        match p.get(phone_id) {
            Some((_, tx)) if tx.send(msg.to_string()).is_ok() => true,
            Some(_) => {
                p.remove(phone_id);
                false
            }
            None => false,
        }
    }

    /// One phone-mic message on socket `conn` (`mic-hello` | `mic-frames` | `mic-pong`), relayed to the
    /// host as a `phone-mic` event. Returns the reply for `mic-hello`; frames and pongs get none.
    fn mic_message(&self, conn: u64, tx: &mpsc::Sender<String>, phone: &mut Option<String>, kind: &str, msg: &Value) -> Option<Value> {
        let num = |k: &str| msg.get(k).and_then(Value::as_f64).filter(|v| v.is_finite());
        match kind {
            "mic-hello" => {
                let Some(id) = msg.get("phoneId").and_then(Value::as_str).filter(|g| valid_id(g)) else {
                    return Some(json!({ "ok": false, "error": "Bad phone id" }));
                };
                let name = msg.get("name").and_then(Value::as_str).and_then(clean_name).unwrap_or_else(|| "Phone".into());
                let slot = msg.get("slot").and_then(Value::as_i64).filter(|s| (-1..16).contains(s)).unwrap_or(-1);
                if let Ok(mut p) = self.phones.lock() {
                    p.insert(id.to_string(), (conn, tx.clone()));
                }
                *phone = Some(id.to_string());
                self.emit("phone-mic", json!({ "type": "join", "phoneId": id, "name": name, "slot": slot }));
                Some(json!({ "ok": true, "phoneId": id, "name": name }))
            }
            "mic-frames" => {
                let id = phone.as_ref()?;
                let frames = msg.get("frames").and_then(Value::as_array)?;
                if frames.len() > MAX_MIC_FRAMES || !frames.iter().all(Value::is_object) {
                    return None;
                }
                self.emit("phone-mic", json!({ "type": "frames", "phoneId": id, "seq": num("seq").unwrap_or(0.0), "frames": frames }));
                None
            }
            "mic-pong" => {
                let id = phone.as_ref()?;
                let (Some(t0), Some(t1), Some(t2)) = (num("t0"), num("t1"), num("t2")) else { return None };
                self.emit("phone-mic", json!({ "type": "pong", "phoneId": id, "id": msg.get("id").cloned().unwrap_or(Value::Null), "t0": t0, "t1": t1, "t2": t2 }));
                None
            }
            _ => None,
        }
    }

    /// A socket closed: if it was the phone's current socket, the phone mic left.
    fn mic_closed(&self, conn: u64, phone: Option<String>) {
        let Some(id) = phone else { return };
        let gone = self
            .phones
            .lock()
            .map(|mut p| {
                if p.get(&id).is_some_and(|(c, _)| *c == conn) {
                    p.remove(&id);
                    true
                } else {
                    false
                }
            })
            .unwrap_or(false);
        if gone {
            self.emit("phone-mic", json!({ "type": "leave", "phoneId": id }));
        }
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

/// A connection: plain TCP or TLS over TCP.
trait NetStream: Read + Write {
    fn set_timeout(&self, d: Option<Duration>) -> io::Result<()>;
}

impl NetStream for TcpStream {
    fn set_timeout(&self, d: Option<Duration>) -> io::Result<()> {
        self.set_read_timeout(d)
    }
}

type TlsStream = rustls::StreamOwned<rustls::ServerConnection, TcpStream>;

impl NetStream for TlsStream {
    fn set_timeout(&self, d: Option<Duration>) -> io::Result<()> {
        self.sock.set_read_timeout(d)
    }
}

fn accept_loop(listener: TcpListener, shared: Arc<Shared>, tls: Option<Arc<rustls::ServerConfig>>) {
    while !shared.stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _peer)) => {
                let sh = shared.clone();
                let tls = tls.clone();
                let _ = std::thread::Builder::new().name("guest-conn".into()).spawn(move || {
                    if stream.set_nonblocking(false).is_err() {
                        return;
                    }
                    stream.set_nodelay(true).ok();
                    match tls {
                        None => {
                            let mut s = stream;
                            let _ = handle_conn(&mut s, false, sh);
                        }
                        Some(cfg) => {
                            let Ok(conn) = rustls::ServerConnection::new(cfg) else { return };
                            let mut s: TlsStream = rustls::StreamOwned::new(conn, stream);
                            let _ = handle_conn(&mut s, true, sh);
                            s.conn.send_close_notify();
                            let _ = s.flush();
                        }
                    }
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

fn read_request<S: Read>(stream: &mut S) -> io::Result<Option<Req>> {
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

fn respond<S: Write>(stream: &mut S, status: &str, ctype: &str, extra: &str, body: &[u8]) -> io::Result<()> {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n{extra}\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn respond_json<S: Write>(stream: &mut S, status: &str, v: &Value) -> io::Result<()> {
    respond(stream, status, "application/json; charset=utf-8", "Cache-Control: no-store\r\n", v.to_string().as_bytes())
}

fn handle_conn<S: NetStream>(stream: &mut S, secure: bool, shared: Arc<Shared>) -> io::Result<()> {
    let mut stream = stream;
    stream.set_timeout(Some(Duration::from_secs(10)))?;
    let Some(req) = read_request(&mut stream)? else {
        return respond(&mut stream, "400 Bad Request", "text/plain", "", b"bad request");
    };
    let (path, _query) = req.path.split_once('?').unwrap_or((req.path.as_str(), ""));
    let path = path.to_string();
    let is_ws = req.headers.get("upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    match (req.method.as_str(), path.as_str()) {
        ("GET", "/ws") if is_ws => ws_session(stream, &req, shared),
        ("GET" | "HEAD", "/mic" | "/mic.html") if secure => {
            let page = MIC_PAGE.replacen(PAGE_MARKER, "<script>window.KARAOKEY_SERVER=1</script>", 1);
            respond(&mut stream, "200 OK", "text/html; charset=utf-8", "Cache-Control: no-cache\r\n", page.as_bytes())
        }
        ("GET" | "HEAD", "/mic" | "/mic.html") => match shared.https_port {
            // plain HTTP -> the secure port (getUserMedia needs it)
            Some(hp) => {
                let host = req.headers.get("host").map(String::as_str).unwrap_or("127.0.0.1");
                let to = format!("https://{}:{hp}/mic", strip_port(host));
                respond(&mut stream, "302 Found", "text/plain", &format!("Location: {to}\r\nCache-Control: no-store\r\n"), to.as_bytes())
            }
            None => respond(&mut stream, "503 Service Unavailable", "text/plain; charset=utf-8", "", b"Phone mics need the secure (HTTPS) server, which is not running."),
        },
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

fn ws_session<S: NetStream>(mut stream: &mut S, req: &Req, shared: Arc<Shared>) -> io::Result<()> {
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
    stream.set_timeout(Some(Duration::from_millis(30)))?;
    let cfg = WebSocketConfig::default().max_message_size(Some(MAX_BODY)).max_frame_size(Some(MAX_BODY));
    let mut ws = WebSocket::from_raw_socket(stream, Role::Server, Some(cfg));
    let (tx, rx) = mpsc::channel::<String>();
    let conn = shared.next_id.fetch_add(1, Ordering::SeqCst);
    if let Ok(mut c) = shared.clients.lock() {
        c.insert(conn, (None, tx.clone()));
    }
    let mut phone: Option<String> = None;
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
        // outbox first (host -> phone clock-sync pings must not wait behind a read)
        while let Ok(frame) = rx.try_recv() {
            if ws.send(Message::text(frame)).is_err() {
                break 'outer;
            }
        }
        match ws.read() {
            Ok(Message::Text(t)) => {
                let msg: Value = serde_json::from_str(t.as_str()).unwrap_or(Value::Null);
                let kind = msg.get("type").and_then(Value::as_str).unwrap_or("").to_string();
                if kind == "time-ping" {
                    // clock sync for the sing-along: answer at once with the server clock
                    let t0 = msg.get("t0").and_then(Value::as_f64).filter(|v| v.is_finite());
                    if let Some(t0) = t0 {
                        let pong = json!({ "type": "time-pong", "t0": t0, "ts": shared.now_ms() });
                        if ws.send(Message::text(pong.to_string())).is_err() {
                            break;
                        }
                    }
                    continue;
                }
                if kind == "sing-sub" {
                    for f in shared.sing_subscribe(conn) {
                        if ws.send(Message::text(f)).is_err() {
                            break 'outer;
                        }
                    }
                    continue;
                }
                if kind.starts_with("mic-") {
                    let was_phone = phone.is_some();
                    let reply = shared.mic_message(conn, &tx, &mut phone, &kind, &msg);
                    if !was_phone && phone.is_some() {
                        // phone mics: poll the outbox often so ping latency stays small and symmetric
                        let _ = ws.get_ref().set_timeout(Some(Duration::from_millis(4)));
                    }
                    if let Some(mut r) = reply {
                        r["type"] = json!("ack");
                        r["for"] = json!(kind);
                        if let Some(rid) = msg.get("rid") {
                            r["rid"] = rid.clone();
                        }
                        if ws.send(Message::text(r.to_string())).is_err() {
                            break;
                        }
                    }
                    continue;
                }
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
        if last_ping.elapsed() > Duration::from_secs(20) {
            last_ping = Instant::now();
            if ws.send(Message::Ping(Vec::new().into())).is_err() {
                break;
            }
        }
    }
    shared.mic_closed(conn, phone);
    if let Ok(mut s) = shared.sing_subs.lock() {
        s.remove(&conn);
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
    // HTTPS for phone mics: self-signed cert persisted in <app data>/tls. Failure only disables phone mics.
    let https = crate::paths::app_data_root(&app)
        .map_err(|e| e.to_string())
        .and_then(|root| crate::tls::load_or_create(&root.join("tls"), &lan_ipv4()).map_err(|e| e.to_string()))
        .map_err(|e| eprintln!("[guests] no HTTPS for phone mics: {e}"))
        .ok()
        .map(|config| HttpsOptions { port: None, config });
    let emit: Emit = Arc::new(move |name: &str, payload: Value| {
        let _ = app.emit(name, payload);
    });
    let srv = GuestServer::start_with(port, https, emit).map_err(|e| format!("Could not open the guest server: {e}"))?;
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

/// Sing along on phones: `{type: "sing-song", key, songId, title, artist, tracks, players}` (once per
/// song), `{type: "sing-pos", key, pos, playing, rate, scores}` (~2/s; the server adds `ts`) or
/// `{type: "sing-end"}`. No-op when the server is not running.
#[tauri::command]
pub fn guest_server_sing(state: tauri::State<GuestState>, msg: Value) -> Result<(), String> {
    if !msg.is_object() {
        return Err("msg must be a JSON object".into());
    }
    match state.0.lock().map_err(|e| e.to_string())?.as_ref() {
        Some(srv) => srv.sing(msg),
        None => Ok(()),
    }
}

/// Relay one JSON message (`{type: "mic-ping", id, t0}` / `{type: "mic-status", ...}`) to a phone mic.
/// Returns false when that phone is not connected.
#[tauri::command]
pub fn guest_mic_send(state: tauri::State<GuestState>, phone_id: String, msg: Value) -> Result<bool, String> {
    if !msg.is_object() {
        return Err("msg must be a JSON object".into());
    }
    Ok(state.0.lock().map_err(|e| e.to_string())?.as_ref().is_some_and(|srv| srv.mic_send(&phone_id, &msg)))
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
        let read_json = |ws: &mut WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>| -> Value {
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
    fn websocket_sing_along_messages() {
        let (srv, _rx) = server();
        let port = srv.port();
        srv.publish(sample_state(""));
        type Ws = WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>;
        let read_json = |ws: &mut Ws| -> Value {
            loop {
                match ws.read().expect("ws read") {
                    Message::Text(t) => return serde_json::from_str(t.as_str()).unwrap(),
                    _ => continue,
                }
            }
        };
        let connect = || -> Ws {
            let (mut ws, _) = tungstenite::connect(format!("ws://127.0.0.1:{port}/ws")).expect("ws connect");
            assert_eq!(read_json(&mut ws)["type"], "state");
            ws
        };
        let mut a = connect();
        let mut other = connect(); // never subscribes: gets no sing-along traffic

        // clock sync: the pong carries the phone's t0 and the server clock
        a.send(Message::text(json!({ "type": "time-ping", "t0": 1234.5 }).to_string())).unwrap();
        let pong = read_json(&mut a);
        assert_eq!(pong["type"], "time-pong");
        assert_eq!(pong["t0"], 1234.5);
        let ts0 = pong["ts"].as_f64().unwrap();
        assert!(ts0 >= 0.0);

        // nothing playing: subscribing says so
        a.send(Message::text(json!({ "type": "sing-sub" }).to_string())).unwrap();
        assert_eq!(read_json(&mut a)["type"], "sing-end");

        // bad host messages are rejected
        assert!(srv.sing(json!({ "type": "sing-song", "key": "k1" })).is_err());
        assert!(srv.sing(json!({ "type": "nope" })).is_err());
        // a position before its song is dropped silently
        assert!(srv.sing(json!({ "type": "sing-pos", "key": "k1", "pos": 1.0, "playing": true })).is_ok());

        let song = json!({
            "type": "sing-song", "key": "k1", "songId": "Ada - Song", "title": "Song", "artist": "Ada",
            "tracks": [[[1.0, 2.0, [[1.0, 0.5, "Hel", 0], [1.5, 0.5, "lo ", 0]]]]],
            "players": [{ "name": "Ada", "color": "#f00", "track": 0 }]
        });
        srv.sing(song.clone()).unwrap();
        let got = read_json(&mut a);
        assert_eq!(got, song, "the song (lines) is relayed as-is, once");
        std::thread::sleep(Duration::from_millis(20));
        srv.sing(json!({ "type": "sing-pos", "key": "k1", "pos": 1.25, "playing": true, "rate": 1, "scores": [120] })).unwrap();
        let pos = read_json(&mut a);
        assert_eq!(pos["type"], "sing-pos");
        assert_eq!(pos["pos"], 1.25);
        assert_eq!(pos["scores"][0], 120);
        let ts = pos["ts"].as_f64().expect("server stamps ts");
        assert!(ts >= ts0 + 15.0, "ts {ts} after ts0 {ts0}");
        assert!(pos.get("tracks").is_none(), "positions never repeat the lines");
        // stale position (other song key) is dropped
        srv.sing(json!({ "type": "sing-pos", "key": "old", "pos": 9.0, "playing": true })).unwrap();

        // a phone that (re)connects and subscribes gets the song + the last position at once
        let mut b = connect();
        b.send(Message::text(json!({ "type": "sing-sub" }).to_string())).unwrap();
        assert_eq!(read_json(&mut b)["key"], "k1");
        let pb = read_json(&mut b);
        assert_eq!((pb["type"].as_str(), pb["pos"].as_f64(), pb["ts"].as_f64()), (Some("sing-pos"), Some(1.25), Some(ts)));

        // pause, then end: both subscribers hear it
        srv.sing(json!({ "type": "sing-pos", "key": "k1", "pos": 2.0, "playing": false })).unwrap();
        assert_eq!(read_json(&mut a)["playing"], false);
        assert_eq!(read_json(&mut b)["playing"], false);
        srv.sing(json!({ "type": "sing-end", "key": "k1" })).unwrap();
        assert_eq!(read_json(&mut a)["type"], "sing-end");
        assert_eq!(read_json(&mut b)["type"], "sing-end");

        // the non-subscriber only ever saw state frames
        srv.publish(sample_state(""));
        assert_eq!(read_json(&mut other)["type"], "state");
        srv.stop();
    }

    // ------------------------------------------------ HTTPS / WSS (phone as a mic)

    /// Test client that accepts the self-signed cert (signatures are still checked).
    #[derive(Debug)]
    struct AcceptAny(Arc<rustls::crypto::CryptoProvider>);

    impl rustls::client::danger::ServerCertVerifier for AcceptAny {
        fn verify_server_cert(
            &self,
            _: &rustls::pki_types::CertificateDer<'_>,
            _: &[rustls::pki_types::CertificateDer<'_>],
            _: &rustls::pki_types::ServerName<'_>,
            _: &[u8],
            _: rustls::pki_types::UnixTime,
        ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
            Ok(rustls::client::danger::ServerCertVerified::assertion())
        }
        fn verify_tls12_signature(
            &self,
            m: &[u8],
            c: &rustls::pki_types::CertificateDer<'_>,
            d: &rustls::DigitallySignedStruct,
        ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
            rustls::crypto::verify_tls12_signature(m, c, d, &self.0.signature_verification_algorithms)
        }
        fn verify_tls13_signature(
            &self,
            m: &[u8],
            c: &rustls::pki_types::CertificateDer<'_>,
            d: &rustls::DigitallySignedStruct,
        ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
            rustls::crypto::verify_tls13_signature(m, c, d, &self.0.signature_verification_algorithms)
        }
        fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
            self.0.signature_verification_algorithms.supported_schemes()
        }
    }

    type ClientTls = rustls::StreamOwned<rustls::ClientConnection, TcpStream>;

    fn tls_connect(port: u16) -> ClientTls {
        let provider = crate::tls::provider();
        let cfg = rustls::ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .unwrap()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AcceptAny(provider)))
            .with_no_client_auth();
        let conn = rustls::ClientConnection::new(Arc::new(cfg), "localhost".try_into().unwrap()).unwrap();
        let tcp = TcpStream::connect(("127.0.0.1", port)).unwrap();
        tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        rustls::StreamOwned::new(conn, tcp)
    }

    fn tls_server(dir: &std::path::Path) -> (GuestServer, Receiver<(String, Value)>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let emit: Emit = Arc::new(move |n: &str, v: Value| {
            let _ = tx.lock().unwrap().send((n.to_string(), v));
        });
        let config = crate::tls::load_or_create(dir, &[]).expect("cert");
        let srv = GuestServer::start_with(Some(0), Some(HttpsOptions { port: Some(0), config }), emit).expect("start");
        (srv, rx)
    }

    #[test]
    fn https_serves_mic_page_with_the_persisted_cert_and_http_redirects() {
        let dir = std::env::temp_dir().join(format!("karaokey-mic-https-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (srv, _rx) = tls_server(&dir);
        let hp = srv.https_port().expect("https port");
        assert_ne!(hp, srv.port());
        let info = srv.info();
        assert!(info.mic_urls[0].starts_with("https://") && info.mic_urls[0].ends_with(&format!(":{hp}/mic")), "{info:?}");

        let mut s = tls_connect(hp);
        write!(s, "GET /mic HTTP/1.1\r\nHost: localhost:{hp}\r\n\r\n").unwrap();
        s.flush().unwrap();
        let mut out = Vec::new();
        let _ = s.read_to_end(&mut out); // close_notify or EOF
        let text = String::from_utf8_lossy(&out);
        assert!(text.starts_with("HTTP/1.1 200"), "{}", &text[..text.len().min(200)]);
        assert!(text.contains("window.KARAOKEY_SERVER=1"));
        assert!(text.contains("PITCHY:BEGIN") && text.contains("window.Pitchy"), "pitchy is inlined");
        // the cert the phone sees is the one persisted in the app data dir
        let peer = s.conn.peer_certificates().expect("peer cert")[0].to_vec();
        assert_eq!(peer, std::fs::read(dir.join("cert.der")).unwrap());

        // plain HTTP: /mic redirects to the secure port, the guest page stays on HTTP
        let mut h = TcpStream::connect(("127.0.0.1", srv.port())).unwrap();
        h.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        write!(h, "GET /mic HTTP/1.1\r\nHost: 192.168.1.20:{}\r\n\r\n", srv.port()).unwrap();
        let mut out = Vec::new();
        h.read_to_end(&mut out).unwrap();
        let text = String::from_utf8_lossy(&out);
        assert!(text.starts_with("HTTP/1.1 302"), "{text}");
        assert!(text.contains(&format!("Location: https://192.168.1.20:{hp}/mic\r\n")), "{text}");
        assert_eq!(http(srv.port(), "GET", "/", None).0, 200);
        srv.stop();

        // restart: same cert
        let (srv, _rx) = tls_server(&dir);
        let mut s = tls_connect(srv.https_port().unwrap());
        write!(s, "GET /api/ping HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
        let mut out = Vec::new();
        let _ = s.read_to_end(&mut out);
        assert!(String::from_utf8_lossy(&out).contains("karaokey"));
        assert_eq!(s.conn.peer_certificates().unwrap()[0].to_vec(), std::fs::read(dir.join("cert.der")).unwrap());
        srv.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wss_phone_mic_round_trip() {
        let dir = std::env::temp_dir().join(format!("karaokey-mic-wss-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (srv, rx) = tls_server(&dir);
        let hp = srv.https_port().unwrap();
        let (mut ws, _) = tungstenite::client(format!("wss://localhost:{hp}/ws"), tls_connect(hp)).expect("wss handshake");
        let read_json = |ws: &mut WebSocket<ClientTls>| -> Value {
            loop {
                match ws.read().expect("wss read") {
                    Message::Text(t) => return serde_json::from_str(t.as_str()).unwrap(),
                    _ => continue,
                }
            }
        };
        assert_eq!(read_json(&mut ws)["type"], "state");

        // not joined yet: frames are ignored, the host cannot reach the phone
        ws.send(Message::text(json!({ "type": "mic-frames", "seq": 1, "frames": [{ "tPhone": 1.0, "hz": 220.0 }] }).to_string())).unwrap();
        assert!(!srv.mic_send("pAnna1234", &json!({ "type": "mic-ping" })));

        ws.send(Message::text(json!({ "type": "mic-hello", "phoneId": "pAnna1234", "name": " Anna ", "slot": 1, "rid": 7 }).to_string())).unwrap();
        let ack = read_json(&mut ws);
        assert_eq!((ack["type"].as_str(), ack["for"].as_str(), ack["ok"].as_bool(), ack["rid"].as_i64()), (Some("ack"), Some("mic-hello"), Some(true), Some(7)));
        let join = next_event(&rx, "phone-mic");
        assert_eq!(join, json!({ "type": "join", "phoneId": "pAnna1234", "name": "Anna", "slot": 1 }));

        // host -> phone ping, phone -> host pong
        assert!(srv.mic_send("pAnna1234", &json!({ "type": "mic-ping", "id": 3, "t0": 1000.5 })));
        let ping = read_json(&mut ws);
        assert_eq!(ping["type"], "mic-ping");
        assert_eq!(ping["t0"], 1000.5);
        ws.send(Message::text(json!({ "type": "mic-pong", "id": 3, "t0": 1000.5, "t1": 5.25, "t2": 5.5 }).to_string())).unwrap();
        let pong = next_event(&rx, "phone-mic");
        assert_eq!(pong, json!({ "type": "pong", "phoneId": "pAnna1234", "id": 3, "t0": 1000.5, "t1": 5.25, "t2": 5.5 }));

        // frames are relayed as-is
        let frames = json!([{ "tPhone": 10.0, "hz": 220.0, "clarity": 0.97, "db": -18.5 }, { "tPhone": 31.3, "hz": 0.0, "clarity": 0.2, "db": -60.0 }]);
        ws.send(Message::text(json!({ "type": "mic-frames", "seq": 2, "frames": frames }).to_string())).unwrap();
        let ev = next_event(&rx, "phone-mic");
        assert_eq!(ev["type"], "frames");
        assert_eq!(ev["seq"], 2.0);
        assert_eq!(ev["frames"], frames);
        // oversized batches are dropped
        let big: Vec<Value> = (0..MAX_MIC_FRAMES + 1).map(|i| json!({ "tPhone": i, "hz": 1 })).collect();
        ws.send(Message::text(json!({ "type": "mic-frames", "seq": 3, "frames": big }).to_string())).unwrap();
        ws.send(Message::text(json!({ "type": "mic-frames", "seq": 4, "frames": [] }).to_string())).unwrap();
        assert_eq!(next_event(&rx, "phone-mic")["seq"], 4.0);

        ws.close(None).unwrap();
        let _ = ws.flush();
        assert_eq!(next_event(&rx, "phone-mic"), json!({ "type": "leave", "phoneId": "pAnna1234" }));
        assert!(!srv.mic_send("pAnna1234", &json!({ "type": "mic-ping" })));
        srv.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn strip_port_and_https_urls() {
        assert_eq!(strip_port("192.168.1.2:7878"), "192.168.1.2");
        assert_eq!(strip_port("karaokey.local"), "karaokey.local");
        assert_eq!(strip_port("[::1]:80"), "[::1]");
        assert_eq!(https_url("http://10.0.0.5:7878/", 7879), "https://10.0.0.5:7879/mic");
    }

    #[test]
    fn stop_frees_the_port() {
        let (srv, _rx) = server();
        let port = srv.port();
        srv.stop();
        std::thread::sleep(Duration::from_millis(50));
        TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).expect("port is free after stop");
    }

    /// Manual check of the real phone pages against the real server:
    /// `KARAOKEY_GUEST_DEMO_SECS=60 cargo test guests::tests::demo_server -- --ignored --nocapture`
    /// then open http://127.0.0.1:7979/ (guest page) or https://<lan-ip>:7980/mic (phone mic; events are
    /// printed, frame batches summarised, and the server pings each phone mic once a second).
    #[test]
    #[ignore]
    fn demo_server() {
        let secs: u64 = std::env::var("KARAOKEY_GUEST_DEMO_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(30);
        let phones: Arc<Mutex<Vec<String>>> = Arc::default();
        let ph = phones.clone();
        let emit: Emit = Arc::new(move |n: &str, v: Value| {
            if v["type"] == "frames" {
                let f = &v["frames"];
                let voiced: Vec<String> = f.as_array().into_iter().flatten().filter(|x| x["hz"].as_f64().unwrap_or(0.0) > 0.0).map(|x| format!("{:.0}", x["hz"].as_f64().unwrap())).collect();
                println!("EVENT {n} frames seq={} n={} voiced_hz={voiced:?}", v["seq"], f.as_array().map_or(0, Vec::len));
            } else {
                println!("EVENT {n} {v}");
            }
            if v["type"] == "join" {
                ph.lock().unwrap().push(v["phoneId"].as_str().unwrap_or("").to_string());
            }
        });
        let dir = std::env::temp_dir().join("karaokey-guest-demo-tls");
        let config = crate::tls::load_or_create(&dir, &lan_ipv4()).expect("cert");
        let srv = GuestServer::start_with(Some(7979), Some(HttpsOptions { port: Some(7980), config }), emit).expect("start");
        println!("LISTENING {:?}", srv.info());
        let mut st = sample_state("");
        st["now"] = json!({ "id": "q0", "songId": "Ada - Song", "title": "Song", "artist": "Ada", "singers": ["Ada"] });
        st["queue"] = json!([{ "id": "q1", "songId": "Bob - Tune", "title": "Tune", "artist": "Bob", "singers": ["Bob"], "requestedBy": "Bob" }]);
        srv.publish(st);
        let t0 = Instant::now();
        let mut id = 0;
        while t0.elapsed() < Duration::from_secs(secs) {
            std::thread::sleep(Duration::from_secs(1));
            for p in phones.lock().unwrap().iter() {
                id += 1;
                srv.mic_send(p, &json!({ "type": "mic-ping", "id": id, "t0": t0.elapsed().as_secs_f64() * 1000.0 }));
            }
        }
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
