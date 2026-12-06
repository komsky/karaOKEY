# Tauri commands (W8, `src-tauri/src/*.rs`)

Call with `invoke(name, args)` from `@tauri-apps/api/core`. JS args are camelCase (Tauri maps them to the
Rust snake_case parameters). Errors reject with a plain string. Aligned with `src/platform/README.md` (W1).

| command | args | returns | notes |
|---|---|---|---|
| `library_dir` | – | `string` | `settings.libraryDir` or `<Music>\KaraOKEY` (`%USERPROFILE%\Music\KaraOKEY`); created if missing; added to asset + fs scope |
| `set_library_dir` | `{ path }` | `string` (resolved dir) | stores `libraryDir` in settings (`""` = back to default) |
| `list_song_dirs` | `{ root }` | `string[]` | folders under `root` (root + 3 levels) containing a `.txt` with `#TITLE`; sorted; does not descend into a song folder. A chart `.txt` path as `root` returns its folder. Missing root -> `[]` |
| `scan_library` | `{ root?, force? }` | `{ songs: { dir, chart, songTxt, mtime, analysisJson?, metaJson?, coverPath?, audioFiles[] }[], stats: { dirs, songs, read, cached, ms, threads } }` | `src/library_index.rs`. One call for the whole library (`root` default = `library_dir`; a chart `.txt` = its folder): same folders as `list_song_dirs` (root + 3 levels, a song folder is not descended into), walked level by level on up to 8 threads. Chart = `song.txt`, else a `.txt` with `#TITLE` that is not readme/license/notes; texts decoded like `read_text`; `coverPath` = absolute `#COVER` file if it exists; `mtime` = newest file, ms. Persistent index `<app cache>/library-index-<hash of root>.bin` (binary, length-prefixed) keyed by folder path + hash of its files' name/size/mtime: unchanged folders are not read again; kept in memory between calls; written on a background thread. `force` re-reads everything. Sorted by folder (case-insensitive). Missing root -> no songs |
| `list_dir` | `{ path }` | `{ name, path, isDir, size, modified }[]` | non-recursive, `modified` = ms epoch |
| `path_exists` | `{ path }` | `boolean` | |
| `read_text` | `{ path }` | `string` | UTF-8 (BOM stripped), UTF-16 with BOM, else `#ENCODING:` code page (CP1250 for Polish charts) or Windows-1252. Error if missing |
| `read_bytes` | `{ path }` | `ArrayBuffer` | raw `tauri::ipc::Response` |
| `write_text` | `{ path, contents }` | – | UTF-8 no BOM, parent dirs created, atomic (temp + rename) |
| `write_bytes` | `{ path, data: number[] }` **or** raw body `invoke('write_bytes', u8array, { headers: { path: encodeURIComponent(p) } })` | – | atomic; JSON form works everywhere (raw-body headers did not arrive on Linux WebKitGTK) |
| `copy_dir` | `{ src, dst }` | `number` files copied | recursive, overwrites, refuses dst inside src |
| `copy_file` | `{ src, dst }` | – | creates parent dirs |
| `get_settings` | – | `string` | JSON text of `<app config dir>/settings.json` (`"{}"` if none). Windows: `%APPDATA%\com.komsky.karaokey\settings.json` |
| `set_settings` | `{ json: string }` (or `{ value: object }`) | – | replaces the whole object (must be a JSON object) |
| `open_path` | `{ path }` | – | Explorer / `open` / `xdg-open` |
| `set_fullscreen` | `{ on }` | – | current window |
| `is_fullscreen` | – | `boolean` | |
| `pick_folder` | `{ title? }` | `string \| null` | picked folder is added to asset + fs scope |
| `pick_files` | `{ filters?: {name, extensions[]}[], multiple?: boolean (default true), title? }` | `string[]` | |
| `allow_path` | `{ path }` | – | add a folder/file to asset + fs scope at runtime (e.g. drag-dropped paths) |
| `app_info` | – | `{ version, os, libraryDir, configDir, dataDir }` | |
| `analyzer_status` | – | `{ installed, device?, version?, python?, providers?, features?, os?, packages?, message? }` | `installed` = venv exists **and** `ping` answered (20 s timeout, + 60 s when the call had to start the sidecar; first ping starts it) |
| `analyzer_setup` | – | same shape as status (rejects on failure) | streams `analyzer-log` events; see below |
| `analyzer_call` | `{ method, params }` | JSON-RPC `result` | rejects with `error.message`. Supervised (`src/sidecar.rs`): per-method timeouts (`ping` 20 s, `cancel` 15 s, `models` 60 s, `suno_info` 90 s, `audio_info` 120 s, `repitch` 900 s, + 60 s on a fresh sidecar); `import` / `download_models` / `self_test` have no timeout but a heartbeat: no progress event for that `jobId` for 5 min emits `analyzer-event` `{event:"stuck", jobId, method, stage, idleSec, message}` (then `{event:"resumed", jobId, stage}` when it moves again; cancel with method `cancel`). If the sidecar dies, pending calls reject with the exit code + last 30 stderr lines and the next call restarts it; a call whose sidecar died within 10 s of starting is retried once automatically. `import` params are logged and kept (redacted) for diagnostics (`logs/last-import.json`) |
| `diagnostics_report` | `{ client?: { userAgent?, mics?, library?, importErrors?, extra? }, save?: boolean }` | `{ text, path? }` | plain-text report: app version, OS, WebView version, GPUs, analyzer runtime + ping (device, ONNX providers, package versions) + models, sidecar crash history, last import params, settings, the `client` parts, last 300 lines of `analyzer.log`. Everything is redacted (`src/redact.rs`: tokens, cookies, JWTs, signatures, the settings' secret values). `save: true` writes `<data>/diagnostics/karaokey-diagnostics-<UTC time>.txt` and opens that folder |
| `analyzer_self_test` | `{ jobId? }` | `{ ok, totalMs, at, steps: [{ name, label, ok, ms, detail, skipped? }] }` | steps: `ping` (start + ping), then the analyzer's `self_test`: `environment`, `decode-mp3`, `decode-m4a` (bundled 3 s files), `pitch-swiftf0`, `import` (synthetic song with known lyrics, offline). Progress: `analyzer-event` with `jobId`, `stage:"selftest"` |
| `analyzer_stop` | – | – | closes stdin, kills after 1.5 s |
| `suno_sign_in` | – | `string` (Cookie header `__client=...; __session=...`) | `src/suno_auth.rs`. Opens a `suno-signin` window ("Sign in to Suno") on https://suno.com/sign-in, polls its cookies for suno.com / clerk.suno.com / auth.suno.com every second until Clerk has signed in (`__session`, or `__client` + `__client_uat` > 0), then closes the window. The frontend stores the result as `sunoToken`. Rejects `"sign-in cancelled"` when the user closes the window, after 15 min with a timeout, or if the window is already open (focuses it). The window has no capability (no IPC); cookie values are never logged |
| `guest_server_start` | `{ port? }` | `{ urls: string[], port, micUrls: string[], httpsPort? }` | LAN guest server on `0.0.0.0:<port>` (default 7878; if busy the next 10 ports, then any free port). Returns the running one if already started (unless another `port` is asked). `urls` = `http://<ip>:<port>/` per LAN IPv4 (default-route interface first, then 192.168.x, 10.x, 172.16.x; link-local/loopback skipped; `127.0.0.1` if none). Also opens the HTTPS port for phone mics (port + 1, else the next 10, else any): `micUrls` = `https://<ip>:<httpsPort>/mic`, same order; empty / no `httpsPort` if the certificate could not be made |
| `guest_server_stop` | – | – | closes the listener and every phone socket (also on app exit) |
| `guest_server_status` | – | `{ urls, port, micUrls, httpsPort? } \| null` | |
| `guest_mic_send` | `{ phoneId, msg }` | `boolean` | relay one JSON object to a phone mic's socket (`{type:"mic-ping", id, t0}`, `{type:"mic-status", player?, slotLabel?, rttMs?}`); false if that phone is not connected |
| `guest_server_publish` | `{ value: GuestPublicState }` (object or JSON string) | – | snapshot phones see (`src/platform/types.ts`). Songs may carry `coverPath` (absolute): replaced by `cover: "/cover/<n>?k=<hash>"`, only those files are served. Pushed to every WS client |
| `guest_server_sing` | `{ msg: SingAlongMessage }` | – | sing along on phones (`src/ui/guests/singalong.ts`): `{type:"sing-song", key, songId, title, artist, tracks, players}` (once per song; kept for late subscribers), `{type:"sing-pos", key, pos, playing, rate, phase, scores}` (~2/s + on pause/seek; the server adds `ts` = its clock in ms; dropped if `key` is not the current song), `{type:"sing-end"}`. Sent only to sockets that sent `sing-sub`; no-op when the server is not running |
| `check_update` | `{ force?: boolean }` | `{ available, version, currentVersion, notes, setupUrl, sizeBytes, publishedAt }` | `src/updates.rs`: GET `https://api.github.com/repos/komsky/karaOKEY/releases/tags/nightly` (User-Agent `KaraOKEY/<version>`, no auth, 20 s timeout). Version from the `KaraOKEY_<version>_<arch>-setup.exe` asset, compared as semver with the app version; `notes` = release body (CRLF -> LF). Cached 1 h (`force` skips). Rejects when offline / rate-limited (the UI stays silent) |
| `download_update` | `{ url, expectedSize? }` | `string` saved path | only `https://github.com/komsky/karaOKEY/releases/download/<tag>/<file>.exe\|.msi` (owner/repo case-insensitive; no query, `..`, `%`, extra segments). Saves to Downloads (fallback `<app cache>/updates`) via `<file>.part`; emits `update-progress`; size must match Content-Length and `expectedSize` |
| `run_installer` | `{ path }` | – | only the file the last `download_update` saved; Windows: starts it detached (`.msi` via `msiexec /i`, interactive), then the app exits after 0.4 s. Other OSes reject |

## Events
- `analyzer-event` — payload = every stdout object that has an `"event"` key (e.g. `{event:"progress", jobId, stage, progress, message}`).
- `analyzer-event` also carries supervisor events `{event:"stuck"|"resumed", jobId, ...}` (see `analyzer_call`) and
  `download_models` progress: `{event:"progress", jobId, stage:"download", progress (all models), message, model, file, bytes,
  total, modelBytes, modelTotal, speed (B/s), eta (s), index, count}`.
- `analyzer-log` — payload = string; sidecar stderr lines, non-JSON stdout lines, and `uv sync` output during setup.
  Also appended to `%LOCALAPPDATA%\KaraOKEY\logs\analyzer.log`. Lines are redacted before they are emitted or written.

- `guest-join` `{guestId, name}`, `guest-leave` `{guestId, name}` (last WebSocket of that guest closed),
  `guest-request` `{guestId, name, songId, requestId}` (songId checked against the published songs),
  `guest-reaction` `{guestId, name, kind: "clap"|"heart"|"fire"|"laugh"}` (max 5/s per guest), `guest-skip` `{guestId, name}`.
- `phone-mic` — phone mics (payload = `PhoneMicEvent` in `src/platform/types.ts`): `{type:"join", phoneId, name, slot}` (every
  `mic-hello`, phones repeat it every 5 s), `{type:"frames", phoneId, seq, frames:[{tPhone, hz, clarity, db}]}` (relayed as sent,
  max 128 per batch), `{type:"pong", phoneId, id, t0, t1, t2}`, `{type:"leave", phoneId}` (that phone's socket closed).
- `update-progress` `{ received, total }` — `download_update` progress (bytes; `total` 0 if unknown), at most every 150 ms + once at the end.

## Guest server (`src/guests.rs`)
- HTTP/1.1 on std threads + `tungstenite` + `if-addrs`; connections are `Connection: close` except `/ws`.
- HTTPS (phone as a mic; `getUserMedia` needs a secure context): a second listener with `rustls` (ring provider) and a self-signed
  ECDSA cert made once by `rcgen` (`src/tls.rs`), stored in `<app data>/tls/cert.der|key.der|cert.pem` (`%LOCALAPPDATA%\KaraOKEY\tls`)
  so phones accept the warning only once. SANs: `karaokey.local`, `localhost`, `127.0.0.1` + the LAN IPs at creation time. Serves
  everything the HTTP port does plus `GET /mic` (`public/mic.html`, embedded, marker -> `window.KARAOKEY_SERVER=1`). On plain HTTP
  `/mic` answers `302` to `https://<same host>:<httpsPort>/mic`. If the cert cannot be made, the guest server still starts without HTTPS.
- Routes: `GET /` (also `/guest.html`) = `public/guest.html` embedded with `include_str!` (the marker
  `<!--KARAOKEY:SERVER-->` becomes `window.KARAOKEY_SERVER=1`), `GET /api/state`, `GET /api/ping`,
  `POST /api/join|request|reaction|skip` (JSON body `{guestId?, name?, songId?, kind?}` -> `{ok, ...}` or 400 `{ok:false, error}`),
  `GET /cover/<n>`, `GET /ws`.
- WebSocket: server sends `{type:"state", state}` on connect and on every publish; client sends `{type:"join"|"request"|"reaction"|"skip", ...}`
  (guestId remembered per socket after join), server answers `{type:"ack", for, ok, rid?, guestId?, requestId?, error?}`.
- Phone mic messages on `/ws` (any port): `mic-hello {phoneId, name, slot}` -> ack `{type:"ack", for:"mic-hello", ok, phoneId, name}` and
  `phone-mic` join (the socket becomes that phone's: host messages via `guest_mic_send`, read poll drops to 4 ms so pings are not
  delayed); `mic-frames {seq, frames}` and `mic-pong {id, t0, t1, t2}` are relayed without a reply. Pitch detection, clock sync and
  interpolation are not done here: see `src/audio/remote-mic.ts`.
- Sing along on `/ws`: `{type:"sing-sub"}` -> the current `sing-song` + last `sing-pos` (or `sing-end` when nothing plays), then every
  `guest_server_sing` message; `{type:"time-ping", t0}` -> `{type:"time-pong", t0, ts}` at once (NTP-style clock sync; the phone keeps the
  lowest round-trip sample and interpolates the position with requestAnimationFrame, see the `SINGALONG` block in `public/guest.html`).
- Names: control chars dropped, spaces collapsed, max 20 chars. Bodies max 64 KB, 96 sockets max.
- Windows: the first bind on `0.0.0.0` triggers the Windows Defender Firewall prompt; the lobby tells the host to allow Private networks.
- Tests: `cargo test guests` (ephemeral port: page, state + covers, POST actions, WS round-trip, stop frees the port; HTTPS `/mic`
  with the persisted cert + HTTP redirect, sing-along messages over WS, WSS phone-mic round trip with a test client that accepts the self-signed cert) and
  `cargo test tls` (cert made once, reused, replaced when corrupt). Manual: `demo_server` (ignored test) also serves https://<ip>:7980/mic.

## Analyzer runtime
- Bundled resources: `resources/analyzer/` (copy of `analyzer/` made by `scripts/prepare-resources.mjs`) and
  `resources/bin/uv.exe` (Windows, downloaded at build time). Non-Windows: `uv` from PATH / `~/.local/bin` / `~/.cargo/bin`;
  override with `KARAOKEY_UV`.
- `analyzer_setup`: copies the bundled project to `%LOCALAPPDATA%\KaraOKEY\analyzer-src` (Program Files is read-only;
  dev builds use the repo `analyzer/` in place; override `KARAOKEY_ANALYZER_DIR`), then
  `uv sync --project <src> --python 3.11 --no-dev --extra separation --extra align --extra rmvpe` (all extras except `full`;
  on failure retries with `separation,align`, then core only; override with `KARAOKEY_UV_EXTRAS=a,b` or
  `[tool.karaokey] setup-extras = [...]` in analyzer/pyproject.toml), then pings.
- Env for uv and the sidecar: `UV_PROJECT_ENVIRONMENT=%LOCALAPPDATA%\KaraOKEY\analyzer-venv`, `UV_PYTHON_INSTALL_DIR=...\python`,
  `UV_CACHE_DIR=...\uv-cache`, `UV_PYTHON_PREFERENCE=only-managed`, `KARAOKEY_MODELS=...\models`, `HF_HOME`, `TORCH_HOME`,
  `PYTHONUTF8=1`, `PYTHONUNBUFFERED=1`. Windows processes use `CREATE_NO_WINDOW`.
- Sidecar process: `<venv>\Scripts\python.exe -m karaokey_analyzer serve` (one process, so stop/kill is reliable);
  falls back to `uv run --project <src> --no-sync karaokey-analyzer serve` (force with `KARAOKEY_ANALYZER_VIA_UV=1`).
  Requests are `{"id": n, "method", "params"}` with an incrementing id; responses matched by id.

## Webview
- Microphone/camera/autoplay permission requests are auto-allowed (`Builder::on_permission_request`, Tauri >= 2.12) —
  no WebView2 prompt on Windows.
- Asset protocol enabled (scope `**` + runtime additions) so `convertFileSrc(path)` works for audio/covers
  (`http://asset.localhost/...` on Windows, `asset://localhost/...` on Linux/macOS).
- CSP allows `asset:`/`http://asset.localhost`, `blob:`, `mediastream:`, Google Fonts, `https:` images/fetch, `unsafe-eval` (pixi.js).
- Plugins registered: fs (scope `**`), dialog, shell (`open`), http (`https://*`, `http://*`).
