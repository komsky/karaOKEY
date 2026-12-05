/**
 * CONTRACT 5: platform layer. Owned by W1 (chart/library/platform).
 * Two implementations: tauri.ts (desktop, real files + analyzer sidecar) and web.ts
 * (browser dev mode: IndexedDB + File objects, analyzer unavailable).
 * UI code calls ONLY this interface via `import { platform } from "@/platform"`.
 */
import type { SongEntry } from "../chart/types";

export interface ImportRequest {
  /** Suno song URL or id, OR local audio file path(s) */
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
