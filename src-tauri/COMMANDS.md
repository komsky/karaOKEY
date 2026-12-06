# Tauri commands (W8, `src-tauri/src/*.rs`)

Call with `invoke(name, args)` from `@tauri-apps/api/core`. JS args are camelCase (Tauri maps them to the
Rust snake_case parameters). Errors reject with a plain string. Aligned with `src/platform/README.md` (W1).

| command | args | returns | notes |
|---|---|---|---|
| `library_dir` | – | `string` | `settings.libraryDir` or `<Music>\KaraOKEY` (`%USERPROFILE%\Music\KaraOKEY`); created if missing; added to asset + fs scope |
| `set_library_dir` | `{ path }` | `string` (resolved dir) | stores `libraryDir` in settings (`""` = back to default) |
| `list_song_dirs` | `{ root }` | `string[]` | folders under `root` (root + 3 levels) containing a `.txt` with `#TITLE`; sorted; does not descend into a song folder. A chart `.txt` path as `root` returns its folder. Missing root -> `[]` |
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
| `analyzer_status` | – | `{ installed, device?, version?, python?, providers?, features?, message? }` | `installed` = venv exists **and** `ping` answered (120 s timeout; first ping starts the sidecar) |
| `analyzer_setup` | – | same shape as status (rejects on failure) | streams `analyzer-log` events; see below |
| `analyzer_call` | `{ method, params }` | JSON-RPC `result` | rejects with `error.message`; no timeout (imports take minutes). Starts the sidecar on demand, restarts it if it died |
| `analyzer_stop` | – | – | closes stdin, kills after 1.5 s |
| `guest_server_start` | `{ port? }` | `{ urls: string[], port }` | LAN guest server on `0.0.0.0:<port>` (default 7878; if busy the next 10 ports, then any free port). Returns the running one if already started (unless another `port` is asked). `urls` = `http://<ip>:<port>/` per LAN IPv4 (default-route interface first, then 192.168.x, 10.x, 172.16.x; link-local/loopback skipped; `127.0.0.1` if none) |
| `guest_server_stop` | – | – | closes the listener and every phone socket (also on app exit) |
| `guest_server_status` | – | `{ urls, port } \| null` | |
| `guest_server_publish` | `{ value: GuestPublicState }` (object or JSON string) | – | snapshot phones see (`src/platform/types.ts`). Songs may carry `coverPath` (absolute): replaced by `cover: "/cover/<n>?k=<hash>"`, only those files are served. Pushed to every WS client |

## Events
- `analyzer-event` — payload = every stdout object that has an `"event"` key (e.g. `{event:"progress", jobId, stage, progress, message}`).
- `analyzer-log` — payload = string; sidecar stderr lines, non-JSON stdout lines, and `uv sync` output during setup.
  Also appended to `%LOCALAPPDATA%\KaraOKEY\logs\analyzer.log`.

- `guest-join` `{guestId, name}`, `guest-leave` `{guestId, name}` (last WebSocket of that guest closed),
  `guest-request` `{guestId, name, songId, requestId}` (songId checked against the published songs),
  `guest-reaction` `{guestId, name, kind: "clap"|"heart"|"fire"|"laugh"}` (max 5/s per guest), `guest-skip` `{guestId, name}`.

## Guest server (`src/guests.rs`)
- Plain HTTP/1.1 on std threads + `tungstenite` (no TLS, no ring) + `if-addrs`; connections are `Connection: close` except `/ws`.
- Routes: `GET /` (also `/guest.html`) = `public/guest.html` embedded with `include_str!` (the marker
  `<!--KARAOKEY:SERVER-->` becomes `window.KARAOKEY_SERVER=1`), `GET /api/state`, `GET /api/ping`,
  `POST /api/join|request|reaction|skip` (JSON body `{guestId?, name?, songId?, kind?}` -> `{ok, ...}` or 400 `{ok:false, error}`),
  `GET /cover/<n>`, `GET /ws`.
- WebSocket: server sends `{type:"state", state}` on connect and on every publish; client sends `{type:"join"|"request"|"reaction"|"skip", ...}`
  (guestId remembered per socket after join), server answers `{type:"ack", for, ok, rid?, guestId?, requestId?, error?}`.
- Names: control chars dropped, spaces collapsed, max 20 chars. Bodies max 64 KB, 96 sockets max.
- Windows: the first bind on `0.0.0.0` triggers the Windows Defender Firewall prompt; the lobby tells the host to allow Private networks.
- Tests: `cargo test guests` (ephemeral port: page, state + covers, POST actions, WS round-trip, stop frees the port).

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
