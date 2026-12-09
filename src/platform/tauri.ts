/**
 * Desktop implementation: real files in the library dir + Python analyzer sidecar via Tauri commands
 * implemented by W8 in src-tauri. Command names/args documented in ./README.md. Owned by W1.
 */
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { writeUltraStar } from "../chart";
import type { SongEntry } from "../chart/types";
import type { AnalyzerStatus, AudioFileInfo, ImportProgress, ImportRequest, Platform, SunoClipInfo, SunoCollectionInfo } from "./types";
import { basename, buildEntry, joinPath, pickChartFile, safeFolderName, sortEntries } from "./common";
import { fetchSunoInfoDirect } from "./suno";
import { tauriGuests, tauriPhoneMics } from "./guests-tauri";
import { createTauriRecordings } from "./recordings-tauri";
import { tauriUpdates } from "./updates-tauri";
import { parseScannedSliced, type ScanResult } from "./scan";

/* ------------------------------------------------------------- small helpers */

async function readText(path: string): Promise<string | undefined> {
  try {
    return await invoke<string>("read_text", { path });
  } catch {
    return undefined;
  }
}
async function readBytes(path: string): Promise<ArrayBuffer> {
  const r = await invoke<ArrayBuffer | number[] | Uint8Array>("read_bytes", { path });
  if (r instanceof ArrayBuffer) return r;
  if (r instanceof Uint8Array) return r.slice().buffer as ArrayBuffer;
  return new Uint8Array(r).buffer as ArrayBuffer;
}
async function listDir(path: string): Promise<{ name: string; isDirectory: boolean; isFile: boolean }[]> {
  const fs = await import("@tauri-apps/plugin-fs");
  return fs.readDir(path);
}

/* ------------------------------------------------------------- state */

const folderById = new Map<string, string>(); // id -> absolute folder
const chartById = new Map<string, string>(); // id -> chart file name (song.txt or community name)
let settingsCache: Record<string, unknown> | null = null;

async function libDir(): Promise<string> {
  return invoke<string>("library_dir");
}

/** list_song_dirs may return folders, or chart .txt paths; normalise to {folder, chart?} */
function splitSongPath(p: string): { folder: string; chart?: string } {
  if (/\.txt$/i.test(p)) {
    const name = basename(p);
    return { folder: p.slice(0, p.length - name.length).replace(/[\\/]+$/, ""), chart: name };
  }
  return { folder: p };
}

async function findChart(folder: string): Promise<string | undefined> {
  if ((await readText(joinPath(folder, "song.txt"))) !== undefined) return "song.txt";
  try {
    return pickChartFile((await listDir(folder)).filter((e) => e.isFile).map((e) => e.name));
  } catch {
    return undefined;
  }
}

async function loadEntry(folder: string, chart?: string): Promise<SongEntry> {
  const id = basename(folder);
  chart = chart ?? chartById.get(id) ?? (await findChart(folder));
  if (!chart) throw new Error(`No UltraStar .txt in ${folder}`);
  const txt = await readText(joinPath(folder, chart));
  if (txt === undefined) throw new Error(`Cannot read ${joinPath(folder, chart)}`);
  folderById.set(id, folder);
  chartById.set(id, chart);
  const entry = buildEntry({
    id,
    folder,
    txt,
    analysisJson: await readText(joinPath(folder, "analysis.json")),
    metaJson: await readText(joinPath(folder, "meta.json")),
  });
  if (entry.song.header.cover) entry.coverUrl = convertFileSrc(joinPath(folder, entry.song.header.cover));
  return entry;
}

async function copyDir(src: string, dest: string): Promise<void> {
  const fs = await import("@tauri-apps/plugin-fs");
  await fs.mkdir(dest, { recursive: true });
  for (const e of await fs.readDir(src)) {
    if (e.isFile) await fs.copyFile(joinPath(src, e.name), joinPath(dest, e.name));
  }
}

/** Timings of the last desktop library load (also on `window.__karaokeyPerf.scan`). */
export const scanPerf: { scanMs?: number; ipcMs?: number; parseMs?: number; firstBatchMs?: number; via?: "scan_library" | "per-file"; stats?: ScanResult["stats"] } = {};

/** Old path: list_song_dirs, then a few IPC reads per song (kept for backends without scan_library). */
async function listSongsPerFile(root: string): Promise<SongEntry[]> {
  const paths = await invoke<string[]>("list_song_dirs", { root });
  const out: SongEntry[] = [];
  for (const p of paths) {
    const { folder, chart } = splitSongPath(p);
    try {
      out.push(await loadEntry(folder, chart));
    } catch (e) {
      console.warn("[platform/tauri] skipping song", p, e);
    }
  }
  return out;
}

/**
 * Every song in the library. One `scan_library` call returns all chart / analysis / meta texts
 * (src-tauri/src/library_index.rs); they are parsed in short slices. `onPartial` gets the first
 * screenful (display order) as soon as it is parsed, then the growing list.
 */
export async function listSongsProgressive(onPartial?: (soFar: SongEntry[]) => void): Promise<SongEntry[]> {
  const root = await libDir();
  const t0 = performance.now();
  let res: ScanResult;
  try {
    res = await invoke<ScanResult>("scan_library", { root });
  } catch (e) {
    console.warn("[platform/tauri] scan_library failed, reading songs one by one", e);
    scanPerf.via = "per-file";
    const out = sortEntries(await listSongsPerFile(root));
    scanPerf.scanMs = performance.now() - t0;
    return out;
  }
  const t1 = performance.now();
  const out = await parseScannedSliced(
    res.songs,
    (entry, s) => {
      folderById.set(entry.id, s.dir);
      chartById.set(entry.id, s.chart);
      if (entry.song.header.cover) entry.coverUrl = convertFileSrc(joinPath(s.dir, entry.song.header.cover));
    },
    onPartial &&
      ((soFar) => {
        scanPerf.firstBatchMs ??= performance.now() - t0;
        onPartial(soFar);
      }),
  );
  const t2 = performance.now();
  Object.assign(scanPerf, { via: "scan_library", stats: res.stats, ipcMs: t1 - t0, parseMs: t2 - t1, scanMs: t2 - t0 });
  return sortEntries(out);
}

/* ------------------------------------------------------------- platform */

export const tauriPlatform: Platform = {
  kind: "tauri",

  listSongs() {
    return listSongsProgressive();
  },

  async getSong(id) {
    const folder = folderById.get(id) ?? joinPath(await libDir(), id);
    return loadEntry(folder);
  },

  async saveSong(entry) {
    const chart = chartById.get(entry.id) ?? "song.txt";
    await invoke("write_text", { path: joinPath(entry.folder, chart), contents: writeUltraStar(entry.song) });
    const meta = { ...(entry.meta ?? {}), edited: true };
    await invoke("write_text", { path: joinPath(entry.folder, "meta.json"), contents: JSON.stringify(meta, null, 2) });
    if (entry.analysis)
      await invoke("write_text", { path: joinPath(entry.folder, "analysis.json"), contents: JSON.stringify(entry.analysis) });
  },

  async fileUrl(entry, relName) {
    return convertFileSrc(joinPath(entry.folder, relName));
  },

  async readFile(entry, relName) {
    return readBytes(joinPath(entry.folder, relName));
  },

  async addFolder() {
    const picked = await invoke<string | null>("pick_folder");
    if (!picked) return 0;
    return addSongPaths([picked]);
  },

  async analyzerStatus(): Promise<AnalyzerStatus> {
    try {
      return await invoke<AnalyzerStatus>("analyzer_status");
    } catch (e) {
      return { installed: false, message: String(e) };
    }
  },

  async setupAnalyzer(onLog) {
    const un = await listen<string>("analyzer-log", (e) => onLog(String(e.payload)));
    try {
      await invoke("analyzer_setup");
    } finally {
      un();
    }
  },

  async startImport(req: ImportRequest, onProgress: (p: ImportProgress) => void): Promise<string> {
    const jobId = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `job-${Date.now()}`;
    if (req.audioFile && !req.audioPath) throw new Error("Pick the audio file with the desktop file picker");
    let last: ImportProgress = { jobId, stage: "ingest", progress: 0 };
    const un = await listen<Record<string, unknown>>("analyzer-event", (e) => {
      const ev = e.payload;
      if (!ev || ev.jobId !== jobId) return;
      if (ev.event === undefined || ev.event === "progress") {
        last = {
          jobId,
          stage: (ev.stage as ImportProgress["stage"]) ?? "ingest",
          progress: Number(ev.progress ?? 0),
          message: ev.message as string | undefined,
        };
        onProgress(last);
      } else if (ev.event === "stuck") {
        // supervisor heartbeat (src-tauri/src/sidecar.rs): no progress for 5 min; the import keeps running
        onProgress({ ...last, message: String(ev.message ?? "No progress for a while; the analyzer may be stuck.") });
      }
    });
    onProgress(last); // hands the job id to the caller right away (cancel before the analyzer's first event)
    try {
      const sunoToken = await tauriPlatform.getSetting<string>("sunoToken", "");
      const quality = await tauriPlatform.getSetting<string>("importQuality", "");
      const separation = await tauriPlatform.getSetting<string>("separationProfile", "");
      const params: Record<string, unknown> = {
        jobId,
        libraryDir: await libDir(),
        sunoUrl: req.sunoUrl,
        audioPath: req.audioPath,
        vocalsPath: req.vocalsPath,
        lyrics: req.lyrics,
        title: req.title,
        artist: req.artist,
        language: req.language && req.language !== "auto" ? req.language : undefined,
        sunoToken: sunoToken || undefined,
        quality: quality === "fast" || quality === "best" ? quality : undefined,
        separation: separation === "karaoke" || separation === "fast" ? separation : undefined,
      };
      for (const k of Object.keys(params)) if (params[k] === undefined || params[k] === "") delete params[k];
      const res = await invoke<{ songDir: string; songId?: string }>("analyzer_call", { method: "import", params });
      const songId = basename(res.songDir);
      folderById.set(songId, res.songDir);
      onProgress({ jobId, stage: "done", progress: 1, songId });
      return songId;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      onProgress({ jobId, stage: "error", progress: 1, message });
      throw new Error(message);
    } finally {
      un();
    }
  },

  async sunoInfo(urls: string[]): Promise<SunoClipInfo[]> {
    if (!urls.length) return [];
    try {
      const sunoToken = await tauriPlatform.getSetting<string>("sunoToken", "");
      const res = await invoke<SunoClipInfo[]>("analyzer_call", {
        method: "suno_info",
        params: sunoToken ? { urls, sunoToken } : { urls },
      });
      if (Array.isArray(res)) return res;
    } catch (e) {
      console.warn("[platform/tauri] suno_info via analyzer failed, asking Suno directly", e);
    }
    return fetchSunoInfoDirect(urls);
  },

  async sunoSignIn(): Promise<string> {
    try {
      return await invoke<string>("suno_sign_in");
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : String(e));
    }
  },

  async sunoResolve(urls: string[]): Promise<SunoCollectionInfo[]> {
    if (!urls.length) return [];
    try {
      const sunoToken = await tauriPlatform.getSetting<string>("sunoToken", "");
      const res = await invoke<SunoCollectionInfo[]>("analyzer_call", {
        method: "suno_resolve",
        params: sunoToken ? { urls, sunoToken } : { urls },
      });
      if (Array.isArray(res)) return res;
      throw new Error("unexpected answer from the analyzer");
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return urls.map((url) => ({ url, clips: [], error: message, code: "analyzer" }));
    }
  },

  async cancelImport(jobId: string): Promise<boolean> {
    try {
      const res = await invoke<{ ok?: boolean }>("analyzer_call", { method: "cancel", params: { jobId } });
      return !!res?.ok;
    } catch (e) {
      console.warn("[platform/tauri] cancel failed", e);
      return false;
    }
  },

  async audioInfo(paths: string[]): Promise<AudioFileInfo[]> {
    if (!paths.length) return [];
    try {
      const res = await invoke<AudioFileInfo[]>("analyzer_call", { method: "audio_info", params: { paths } });
      if (Array.isArray(res)) return res;
    } catch (e) {
      console.warn("[platform/tauri] audio_info failed", e);
    }
    return paths.map((p) => ({ path: p, name: basename(p).replace(/\.[^.]+$/, "") }));
  },

  async repitch(entry, lines) {
    await invoke("analyzer_call", { method: "repitch", params: lines ? { songDir: entry.folder, lines } : { songDir: entry.folder } });
    return loadEntry(entry.folder);
  },

  async getSetting<T>(key: string, fallback: T): Promise<T> {
    if (!settingsCache) {
      try {
        settingsCache = JSON.parse((await invoke<string>("get_settings")) || "{}") ?? {};
      } catch {
        settingsCache = {};
      }
    }
    return key in settingsCache! ? (settingsCache![key] as T) : fallback;
  },

  async setSetting<T>(key: string, value: T) {
    if (!settingsCache) await tauriPlatform.getSetting(key, null);
    settingsCache![key] = value;
    await invoke("set_settings", { json: JSON.stringify(settingsCache, null, 2) });
    if (key === "libraryDir" && typeof value === "string") {
      await invoke("set_library_dir", { path: value });
      folderById.clear();
      chartById.clear();
    }
  },

  async setFullscreen(on) {
    await invoke("set_fullscreen", { on });
  },

  libraryDir: libDir,

  async openLibraryDir() {
    await invoke("open_path", { path: await libDir() });
  },
  guests: tauriGuests,
  phoneMics: tauriPhoneMics,
  recordings: createTauriRecordings(() => tauriPlatform),
  updates: tauriUpdates,
};

/** Desktop extras (not part of the Platform contract). */
export async function pickFiles(filters?: { name: string; extensions: string[] }[]): Promise<string[]> {
  return invoke<string[]>("pick_files", { filters: filters ?? [] });
}
export async function pickFolder(): Promise<string | null> {
  return invoke<string | null>("pick_folder");
}

/**
 * Copy UltraStar song folders into the library. Each path may be a song folder, a chart .txt file,
 * or a parent folder containing song folders. Returns number of songs added.
 */
export async function addSongPaths(paths: string[]): Promise<number> {
  const root = await libDir();
  const sources: string[] = [];
  const chartIn = async (dir: string) => {
    try {
      return pickChartFile((await listDir(dir)).filter((e) => e.isFile).map((e) => e.name));
    } catch {
      return undefined;
    }
  };
  for (let p of paths) {
    if (/\.txt$/i.test(p)) p = splitSongPath(p).folder;
    if (await chartIn(p)) {
      sources.push(p);
      continue;
    }
    let entries: { name: string; isDirectory: boolean }[] = [];
    try {
      entries = await listDir(p);
    } catch {
      continue;
    }
    for (const e of entries.filter((x) => x.isDirectory)) {
      const sub = joinPath(p, e.name);
      if (await chartIn(sub)) sources.push(sub);
    }
  }
  let n = 0;
  for (const src of sources) {
    const dest = joinPath(root, safeFolderName(basename(src)));
    if (dest !== src) await copyDir(src, dest);
    n++;
  }
  return n;
}
