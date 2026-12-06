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
  stage: "download" | "ingest" | "separate" | "align" | "syllables" | "pitch" | "notes" | "chart" | "done" | "error";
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
}
