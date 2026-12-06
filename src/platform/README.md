# src/platform (W1)

`import { platform, isTauri, listenForSongDrops } from "@/platform"` — `platform` implements `Platform` (types.ts).
`web.ts` = browser (bundled `fixtures/charts/*` via `import.meta.glob` + user folders in IndexedDB, settings in
localStorage, analyzer unavailable: "AI import needs the desktop app"). `tauri.ts` = desktop.

Behaviour notes for all streams:
- `saveSong(entry)` writes the chart (song.txt, or the original community .txt name), `meta.json` with `edited: true`
  (this clears "needs-review"), and `analysis.json` if `entry.analysis` is set.
- `status` = `"needs-review"` when analysis.json has a word with confidence < 0.5 and meta.edited is not true, else `"ready"`.
- `startImport` resolves with the new **songId** (folder basename) when the import finishes; progress callbacks
  end with `stage: "done"` (with `songId`) or `stage: "error"`.
- Song id = folder name. `listenForSongDrops(onAdded)` handles drag-drop on web (IndexedDB) and desktop (native drop, copies to library).
- Desktop extras in `tauri.ts`: `addSongPaths(paths)`, `pickFiles(filters)`, `pickFolder()`.

## Tauri commands W8 must implement (exact names; JS camelCase args = Rust snake_case args)
| command | args | returns |
|---|---|---|
| `library_dir` | – | `string` absolute library dir (create it if missing) |
| `set_library_dir` | `{ path }` | – |
| `list_song_dirs` | `{ root }` | `string[]` absolute paths of song folders (immediate subdirs containing a `.txt`; a chart `.txt` path is accepted too) |
| `read_text` | `{ path }` | `string` (UTF-8, lossy / latin-1 fallback ok); **error if missing** |
| `read_bytes` | `{ path }` | bytes (`tauri::ipc::Response` -> ArrayBuffer preferred, `Vec<u8>` ok) |
| `write_text` | `{ path, contents }` | – (create parent dirs) |
| `get_settings` | – | `string` JSON of all settings (`"{}"` if none). Stored in app config dir `settings.json` |
| `set_settings` | `{ json }` | – writes that JSON string to `settings.json` |
| `analyzer_status` | – | `{ installed, device?, message? }` |
| `analyzer_setup` | – | resolves when done; emits event `analyzer-log` (payload: string line) |
| `analyzer_call` | `{ method, params }` | JSON-RPC `result` (rejects with `error.message`); forwards every sidecar event object as Tauri event `analyzer-event` (payload = the event JSON, has `jobId`) |
| `open_path` | `{ path }` | – |
| `set_fullscreen` | `{ on }` | – |
| `pick_folder` | – | `string \| null` |
| `pick_files` | `{ filters: {name, extensions[]}[] }` | `string[]` |

Also used: `@tauri-apps/plugin-fs` `readDir`, `mkdir`, `copyFile` (adding folders, finding community `.txt` names)
-> W8: register `tauri-plugin-fs` with `fs:allow-read-dir`, `fs:allow-mkdir`, `fs:allow-copy-file` scoped to `**`;
asset protocol enabled with scope `**` for `convertFileSrc`; drag-drop enabled on the window (default).
Settings key `sunoToken` (if set) is passed to the analyzer `import` call.
Optional `Platform.sunoInfo(urls)` / `audioInfo(paths)` (desktop only; analyzer `suno_info` / `audio_info`, with a
direct Suno clip-API fallback in `suno.ts`) feed the import screen's file-to-link matching. An `ImportRequest` may carry
both `sunoUrl` and `audioPath`: metadata from Suno, audio from the user's downloaded file.

## Guests on phones (`platform.guests?: GuestServerApi`, optional)
`start(port?) -> {urls, port}`, `stop()`, `publish(state: GuestPublicState)`, `onEvent(handler) -> unsubscribe` with
`GuestEvent` = `join | leave | request | reaction | skip` (types in `types.ts`).
- Desktop (`guests-tauri.ts`): Tauri commands `guest_server_start|stop|status|publish`, events `guest-join|leave|request|reaction|skip`
  (see `src-tauri/COMMANDS.md`, "Guest server"). Phones open `http://<lan-ip>:7878/`.
- Web/dev (`guests-web.ts`): BroadcastChannel `karaokey-guests` mock with the same checks; the phone page is `/guest.html`
  (`public/guest.html`, the same file the desktop server embeds) opened in another tab of the same origin.
- App side: `src/ui/guests` (`useGuests` store + publishing bridge, lobby `GuestPanel`, `GuestReactions` overlay).
- Phone as a mic (`platform.phoneMics?: PhoneMicHub`, optional): `send(phoneId, msg)`, `onEvent(handler)` with `PhoneMicEvent` =
  `join | leave | frames | pong`. Desktop (`guests-tauri.ts`): command `guest_mic_send`, event `phone-mic`; phones open
  `GuestServerInfo.micUrls[i]` (`https://<lan-ip>:7879/mic`, self-signed). Web (`guests-web.ts`): BroadcastChannel `karaokey-mics`,
  page `/mic.html`. Host side: `src/audio/remote-mic.ts` (clock sync, interpolation, `phone:<id>` mics in the audio engine),
  wired at startup by `initPhoneMics()` in `src/ui/guests/store.ts`.
  The stage may subscribe to reactions with `onGuestReaction(fn)` or read `useGuests.getState().reactions`.

## Recordings (`platform.recordings?: RecordingsApi`, optional)
`save(entry, {name, kind, singer, blob, createdAt})`, `list()` (newest first), `url(rec)`, `remove(rec)`,
`openFolder?(rec)` (desktop), `canDownload?` (web). Desktop (`recordings-tauri.ts`): files in
`<songDir>/recordings/` via `write_bytes` (raw body, JSON fallback), listed with `list_dir`, deleted with plugin-fs
`remove`, played through `convertFileSrc`. Web (`recordings-web.ts`): IndexedDB `karaokey-recordings`, blob URLs.
Names: `recordingFileName` / `parseRecordingName` (`recordings-common.ts`). See docs/recordings.md.
