/**
 * CONTRACT 5: platform layer. Owned by W1 (chart/library/platform).
 * Two implementations: tauri.ts (desktop, real files + analyzer sidecar) and web.ts
 * (browser dev mode: IndexedDB + File objects, analyzer unavailable).
 * UI code calls ONLY this interface via `import { platform } from "@/platform"`.
 */
import type { SongEntry } from "../chart/types";

export interface ImportRequest {
  /**
   * Suno song URL or id, OR local audio file path(s). Both may be set: then title/artist/lyrics/cover/style
   * come from Suno and the audio from the file (the MP3/WAV the user downloaded from Suno; no token needed).
   */
  sunoUrl?: string;
  audioPath?: string; // desktop path
  audioFile?: File; // web
  vocalsPath?: string; // optional Suno vocal stem
  lyrics?: string; // pasted lyrics (with [Verse] tags allowed)
  title?: string;
  artist?: string;
  language?: "en" | "pl" | "auto";
}

export interface ImportProgress {
  jobId: string;
  stage: "download" | "ingest" | "separate" | "transcribe" | "align" | "syllables" | "pitch" | "notes" | "chart" | "done" | "error";
  /** 0..1 overall */
  progress: number;
  message?: string;
  songId?: string;
}

/** One Suno link's metadata (analyzer `suno_info`). `error` + `code` instead of the fields when it failed. */
export interface SunoClipInfo {
  url: string;
  id?: string;
  title?: string;
  artist?: string;
  durationSec?: number | null;
  coverUrl?: string | null;
  hasLyrics?: boolean;
  tags?: string | null;
  error?: string;
  /** "suno-unreachable" | "suno-bad-link" | "suno" | ... */
  code?: string;
}

/**
 * Songs in a Suno playlist (`suno.com/playlist/<uuid>`) or profile (`suno.com/@handle`) link (analyzer `suno_resolve`).
 * `clips` are the same entries `sunoInfo` returns, with `url` = `https://suno.com/song/<id>`. On failure: `clips: []`
 * plus `error` + `code` (same codes as SunoClipInfo).
 */
export interface SunoCollectionInfo {
  url: string;
  kind?: "playlist" | "profile";
  /** playlist uuid or profile handle */
  id?: string;
  title?: string;
  artist?: string;
  coverUrl?: string | null;
  clips: SunoClipInfo[];
  /** songs Suno says the list has (may include ones that can't be imported) */
  total?: number;
  /** true when not every song could be listed (page / song cap, or a later page failed) */
  truncated?: boolean;
  error?: string;
  code?: string;
}

/** Local audio file facts (analyzer `audio_info`), used to match downloaded Suno MP3s to links. */
export interface AudioFileInfo {
  path: string;
  name: string;
  durationSec?: number | null;
  /** ID3 title/artist when the file has them */
  title?: string;
  artist?: string;
  format?: string | null;
  error?: string;
}

export interface AnalyzerStatus {
  installed: boolean;
  /** "dml" | "cuda" | "cpu" | ... */
  device?: string;
  message?: string;
}

/* ------------------------------------------------------------------ guests (phones on the LAN) */

export type GuestReactionKind = "clap" | "heart" | "fire" | "laugh";
export const GUEST_REACTIONS: GuestReactionKind[] = ["clap", "heart", "fire", "laugh"];

/** What a phone did. Desktop: Tauri events `guest-join|leave|request|reaction|skip`; web: BroadcastChannel. */
export type GuestEvent =
  | { type: "join"; guestId: string; name: string }
  | { type: "leave"; guestId: string; name: string }
  | { type: "request"; guestId: string; name: string; songId: string; requestId: string }
  | { type: "reaction"; guestId: string; name: string; kind: GuestReactionKind }
  | { type: "skip"; guestId: string; name: string };

export interface GuestServerInfo {
  /** phone URLs (one per LAN IPv4 address, best guess first) */
  urls: string[];
  port: number;
  /** "phone as a mic" page URLs (desktop: `https://<lan-ip>:<httpsPort>/mic`; web: `/mic.html`), same order as `urls` */
  micUrls?: string[];
  /** desktop: HTTPS port (self-signed cert); absent when TLS could not start */
  httpsPort?: number;
}

export interface GuestSong {
  id: string;
  title: string;
  artist: string;
  durationSec?: number;
  duet?: boolean;
  language?: string;
  /** URL the phone can load (web mode); the desktop server replaces it from coverPath */
  cover?: string;
  /** desktop: absolute cover path, served as /cover/<n> and never shown to phones */
  coverPath?: string;
}

export interface GuestQueueItem {
  id: string;
  songId: string;
  title: string;
  artist: string;
  singers: string[];
  requestedBy?: string;
  guestId?: string;
}

/** Snapshot the host publishes for phones (`guest_server_publish`). */
export interface GuestPublicState {
  v: 1;
  approvals: boolean;
  songs: GuestSong[];
  now?: GuestQueueItem | null;
  queue: GuestQueueItem[];
  /** requests waiting for the host (approvals on) */
  pending: { requestId: string; songId: string; title: string; artist: string; name: string; guestId: string }[];
  skip?: { votes: number; voters: string[] };
  /** filled in by the server: number of guests who joined */
  guests?: number;
  /** party singers, in slot order: the phone mic page lets a phone take one of these slots */
  players?: { name: string; color?: string; phone?: boolean }[];
}

/* ------------------------------------------------------------------ phone as a mic */

/** One pitch reading from a phone (pitch detected on the phone, same gating as src/audio/pitch.ts). */
export interface PhoneMicFrame {
  /** phone clock (performance.now() ms on the phone) at the analysis window centre */
  tPhone: number;
  /** Hz, 0 when unvoiced / below the gate */
  hz: number;
  clarity: number;
  /** RMS dBFS (>= -120) */
  db: number;
}

/** What a phone mic did. Desktop: Tauri event `phone-mic`; web: BroadcastChannel `karaokey-mics`. */
export type PhoneMicEvent =
  | { type: "join"; phoneId: string; name: string; /** party player index the singer picked, -1 = new singer */ slot: number }
  | { type: "leave"; phoneId: string }
  | { type: "frames"; phoneId: string; seq: number; frames: PhoneMicFrame[] }
  /** answer to a `mic-ping`: t0 = host send time (echoed), t1/t2 = phone receive/send time */
  | { type: "pong"; phoneId: string; id: number; t0: number; t1: number; t2: number };

/** Host -> phone messages. */
export type PhoneMicHostMessage =
  | { type: "mic-ping"; id: number; t0: number }
  | { type: "mic-status"; player?: string; slotLabel?: string; rttMs?: number };

/** Relay between the host and phone mics (pitch is detected on the phone; see src/audio/remote-mic.ts). */
export interface PhoneMicHub {
  /** resolves false when that phone is not connected */
  send(phoneId: string, msg: PhoneMicHostMessage): Promise<boolean>;
  onEvent(handler: (e: PhoneMicEvent) => void): () => void;
}

export interface GuestServerApi {
  /** Start (or return the running) server. Desktop binds 0.0.0.0:<port> (default 7878). */
  start(port?: number): Promise<GuestServerInfo>;
  stop(): Promise<void>;
  publish(state: GuestPublicState): Promise<void>;
  /** subscribe to phone events; returns unsubscribe */
  onEvent(handler: (e: GuestEvent) => void): () => void;
  /** Optional: sing along on phones (desktop `guest_server_sing`; web: BroadcastChannel). Subscribed phones only. */
  sing?(msg: SingAlongMessage): Promise<void>;
}

/** One lyric line for phones: `[start, end, syllables]`, syllable = `[start, duration, text, kind]` (seconds; kind 0 normal, 1 golden, 2 freestyle/rap). */
export type SingLine = [number, number, [number, number, string, number][]];

/**
 * Host -> phones "sing along" stream (see src/ui/guests/singalong.ts). `sing-song` goes once per song (the
 * lines), `sing-pos` ~2/s and on every pause / seek / rate change; the server stamps it with its clock (`ts`, ms).
 */
export type SingAlongMessage =
  | {
      type: "sing-song";
      key: string;
      songId: string;
      title: string;
      artist: string;
      /** lines per chart track used (solo: one track) */
      tracks: SingLine[][];
      players: { name: string; color: string; track: number }[];
    }
  | { type: "sing-pos"; key: string; pos: number; playing: boolean; rate: number; phase: string; scores: number[]; ts?: number }
  | { type: "sing-end"; key?: string };

/* ------------------------------------------------------------------ performance recordings */

/** One saved recording file (a singer's voice, or a mix with the backing track). */
export interface RecordingFile {
  /** stable id: desktop = absolute path, web = IndexedDB key */
  id: string;
  songId: string;
  songTitle: string;
  songArtist: string;
  singer: string;
  kind: "voice" | "mix";
  /** file name, e.g. `2026-12-06_2130-Ania.webm` */
  name: string;
  /** ms epoch */
  createdAt: number;
  size: number;
  mime: string;
  /** desktop: absolute path */
  path?: string;
}

/**
 * Optional recordings store (added for replays, backward compatible).
 * Desktop: `<songDir>/recordings/<date>-<name>.webm` (voice) and `<date>-<name>-mix.webm` (mix), written
 * with the `write_bytes` command. Web: IndexedDB (`karaokey-recordings`), playable via blob URLs.
 */
export interface RecordingsApi {
  save(entry: SongEntry, file: { name: string; kind: "voice" | "mix"; singer: string; blob: Blob; createdAt: number }): Promise<RecordingFile>;
  /** newest first */
  list(): Promise<RecordingFile[]>;
  /** URL an <audio> element can play */
  url(rec: RecordingFile): Promise<string>;
  remove(rec: RecordingFile): Promise<void>;
  /** desktop: open the song's recordings folder */
  openFolder?(rec: RecordingFile): Promise<void>;
  /** web: true when a download link (`<a download>` on a blob URL) can be offered */
  canDownload?: boolean;
}

export interface Platform {
  kind: "tauri" | "web";
  /** list songs in library folder(s) */
  listSongs(): Promise<SongEntry[]>;
  /** re-read one song */
  getSong(id: string): Promise<SongEntry>;
  /** save edited chart (song.txt) */
  saveSong(entry: SongEntry): Promise<void>;
  /** resolve a song-relative file to a URL usable by <audio>/fetch/img */
  fileUrl(entry: SongEntry, relName: string): Promise<string>;
  /** read a song-relative file as bytes */
  readFile(entry: SongEntry, relName: string): Promise<ArrayBuffer>;
  /** user adds an existing UltraStar folder / files */
  addFolder(): Promise<number>;
  /** analyzer */
  analyzerStatus(): Promise<AnalyzerStatus>;
  setupAnalyzer(onLog: (line: string) => void): Promise<void>;
  startImport(req: ImportRequest, onProgress: (p: ImportProgress) => void): Promise<string>;
  /** Optional: metadata for Suno links (title, duration, cover...) without downloading audio. */
  sunoInfo?(urls: string[]): Promise<SunoClipInfo[]>;
  /** Optional: the songs in Suno playlist / profile links, one entry per link, in order. Never rejects. */
  sunoResolve?(urls: string[]): Promise<SunoCollectionInfo[]>;
  /** Optional: stop a running import (`jobId` from its progress events). Resolves false when no such job runs. */
  cancelImport?(jobId: string): Promise<boolean>;
  /**
   * Optional: "Sign in to Suno". Desktop opens a suno.com sign-in window and resolves with a Cookie header
   * (`__client=...; __session=...`) to store as the `sunoToken` setting; rejects with "sign-in cancelled" when the
   * user closes the window. Web rejects with SUNO_SIGN_IN_DESKTOP_ONLY (common.ts).
   */
  sunoSignIn?(): Promise<string>;
  /** Optional (desktop): duration + ID3 title of local audio files. */
  audioInfo?(paths: string[]): Promise<AudioFileInfo[]>;
  /** re-run pitch/notes for given line indexes after edits */
  repitch(entry: SongEntry, lines?: number[]): Promise<SongEntry>;
  /** key-value settings persistence */
  getSetting<T>(key: string, fallback: T): Promise<T>;
  setSetting<T>(key: string, value: T): Promise<void>;
  /** fullscreen toggle */
  setFullscreen(on: boolean): Promise<void>;
  /** where the library lives */
  libraryDir(): Promise<string>;
  openLibraryDir(): Promise<void>;
  /** Optional: LAN server so guests can join from their phones (desktop: real server; web: BroadcastChannel mock). */
  guests?: GuestServerApi;
  /** Optional: phones as mics (relayed by the guest server; desktop needs `guests.start()` first). */
  phoneMics?: PhoneMicHub;
  /** Optional: saved performance recordings (see RecordingsApi). */
  recordings?: RecordingsApi;
  /** Optional: update notifications (desktop: GitHub nightly release; web: only a test mock). */
  updates?: UpdatesApi;
}

/** A newer build on the rolling "nightly" release (see src-tauri/src/updates.rs). */
export interface UpdateInfo {
  /** true when `version` is newer than `currentVersion` */
  available: boolean;
  version: string;
  currentVersion: string;
  /** release body (Markdown) */
  notes: string;
  /** installer URL (always under https://github.com/komsky/karaOKEY/releases/download/) */
  setupUrl: string;
  sizeBytes: number;
  /** ISO time */
  publishedAt: string;
}

export interface UpdateProgress {
  received: number;
  /** 0 when unknown */
  total: number;
}

export interface UpdatesApi {
  /** version of the running app */
  currentVersion(): Promise<string>;
  /** look for a newer build (cached for an hour unless `force`); rejects when offline */
  check(force?: boolean): Promise<UpdateInfo>;
  /** download the installer; resolves with its saved path */
  download(info: UpdateInfo, onProgress: (p: UpdateProgress) => void): Promise<string>;
  /** start the downloaded installer and quit the app */
  install(path: string): Promise<void>;
}
