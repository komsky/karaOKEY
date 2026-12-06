/**
 * Browser implementation (vite dev / plain web): bundled fixtures + user folders stored in IndexedDB.
 * Analyzer is not available here. Owned by W1.
 */
import { decodeText, writeUltraStar } from "../chart";
import type { SongEntry } from "../chart/types";
import type { AnalyzerStatus, ImportProgress, ImportRequest, Platform } from "./types";
import { NO_ANALYZER, SUNO_SIGN_IN_DESKTOP_ONLY, buildEntry, pickChartFile, safeFolderName, sortEntries } from "./common";
import { createWebGuests, createWebPhoneMics } from "./guests-web";
import { createWebRecordings } from "./recordings-web";
import { createWebUpdates } from "./updates-web";
import { cancelMockImport, mockStartImport, mockSunoInfo, mockSunoResolve, webSunoMock } from "./suno-web";

/* ------------------------------------------------------------- bundled fixtures */

const FIXTURE_TEXT = import.meta.glob("/fixtures/charts/*/*.{txt,json}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const FIXTURE_URL = import.meta.glob("/fixtures/charts/*/*.{mp3,ogg,opus,m4a,wav,flac,jpg,jpeg,png,webp,mp4,webm}", {
  query: "?url",
  import: "default",
  eager: true,
}) as Record<string, string>;

interface FixtureSong {
  name: string;
  files: Map<string, { text?: string; url?: string }>;
}

function fixtureSongs(): Map<string, FixtureSong> {
  const out = new Map<string, FixtureSong>();
  const add = (p: string, v: { text?: string; url?: string }) => {
    const m = /^\/fixtures\/charts\/([^/]+)\/([^/]+)$/.exec(p);
    if (!m) return;
    const [, name, file] = m;
    let s = out.get(name);
    if (!s) out.set(name, (s = { name, files: new Map() }));
    s.files.set(file, { ...s.files.get(file), ...v });
  };
  for (const [p, text] of Object.entries(FIXTURE_TEXT)) add(p, { text });
  for (const [p, url] of Object.entries(FIXTURE_URL)) add(p, { url });
  return out;
}
const FIXTURES = fixtureSongs();

/* ------------------------------------------------------------- IndexedDB */

const DB_NAME = "karaokey";
const FILES = "files"; // key "<songId>/<fileName>" -> Blob

let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(FILES)) req.result.createObjectStore(FILES);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
function reqP<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbPut(key: string, blob: Blob): Promise<void> {
  const d = await db();
  await reqP(d.transaction(FILES, "readwrite").objectStore(FILES).put(blob, key));
}
async function idbGet(key: string): Promise<Blob | undefined> {
  const d = await db();
  return reqP(d.transaction(FILES, "readonly").objectStore(FILES).get(key) as IDBRequest<Blob | undefined>);
}
async function idbKeys(): Promise<string[]> {
  const d = await db();
  return (await reqP(d.transaction(FILES, "readonly").objectStore(FILES).getAllKeys())) as string[];
}
const hasIdb = () => typeof indexedDB !== "undefined";

/** song folder -> file names stored in IndexedDB */
async function storedSongs(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!hasIdb()) return out;
  for (const k of await idbKeys()) {
    const i = k.indexOf("/");
    if (i < 0) continue;
    const id = k.slice(0, i);
    const f = k.slice(i + 1);
    out.set(id, [...(out.get(id) ?? []), f]);
  }
  return out;
}

async function blobText(b: Blob | undefined): Promise<string | undefined> {
  if (!b) return undefined;
  return decodeText(await b.arrayBuffer());
}

/* ------------------------------------------------------------- entries */

const CHART_KEY = new Map<string, string>(); // songId -> chart file name
const urlCache = new Map<string, string>();

async function loadEntry(id: string, stored?: string[]): Promise<SongEntry> {
  const fx = FIXTURES.get(id);
  const storedNames = stored ?? (await storedSongs()).get(id) ?? [];
  const names = [...new Set([...(fx ? [...fx.files.keys()] : []), ...storedNames])];
  const chart = pickChartFile(names);
  if (!chart) throw new Error(`No UltraStar .txt in ${id}`);
  CHART_KEY.set(id, chart);
  const text = async (name: string) => {
    if (storedNames.includes(name)) return blobText(await idbGet(`${id}/${name}`));
    return fx?.files.get(name)?.text;
  };
  const txt = await text(chart);
  if (txt === undefined) throw new Error(`Cannot read ${id}/${chart}`);
  const entry = buildEntry({
    id,
    folder: fx && !storedNames.includes(chart) ? `fixtures/charts/${id}` : `browser/${id}`,
    txt,
    analysisJson: await text("analysis.json"),
    metaJson: await text("meta.json"),
  });
  if (entry.song.header.cover) entry.coverUrl = await fileUrl(entry, entry.song.header.cover).catch(() => undefined);
  return entry;
}

async function fileUrl(entry: SongEntry, relName: string): Promise<string> {
  const key = `${entry.id}/${relName}`;
  const cached = urlCache.get(key);
  if (cached) return cached;
  let url: string | undefined;
  if (hasIdb()) {
    const b = await idbGet(key);
    if (b) url = URL.createObjectURL(b);
  }
  if (!url) url = FIXTURES.get(entry.id)?.files.get(relName)?.url;
  if (!url) {
    const t = FIXTURES.get(entry.id)?.files.get(relName)?.text;
    if (t !== undefined) url = URL.createObjectURL(new Blob([t], { type: "text/plain" }));
  }
  if (!url) throw new Error(`File not found: ${relName}`);
  urlCache.set(key, url);
  return url;
}

function invalidate(id: string) {
  for (const [k, u] of urlCache) {
    if (k.startsWith(id + "/")) {
      if (u.startsWith("blob:")) URL.revokeObjectURL(u);
      urlCache.delete(k);
    }
  }
}

/* ------------------------------------------------------------- adding files */

/** Group files (from <input webkitdirectory> or drag-drop) into song folders and store them. Returns #songs added. */
export async function addWebFiles(files: Iterable<File> | ArrayLike<File>, relPaths?: string[]): Promise<number> {
  const list = Array.from(files as ArrayLike<File>);
  const groups = new Map<string, { name: string; file: File }[]>();
  list.forEach((f, i) => {
    const rel = relPaths?.[i] || (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    const parts = rel.split("/").filter(Boolean);
    const name = parts.pop()!;
    const dir = parts.length ? parts[parts.length - 1] : "";
    const g = groups.get(dir) ?? [];
    g.push({ name, file: f });
    groups.set(dir, g);
  });
  let count = 0;
  for (const [dir, items] of groups) {
    const chart = pickChartFile(items.map((x) => x.name));
    if (!chart) continue;
    let id = dir;
    if (!id) {
      const chartFile = items.find((x) => x.name === chart)!.file;
      const song = buildEntry({ id: "x", folder: "", txt: decodeText(await chartFile.arrayBuffer()) }).song;
      id = `${song.header.artist} - ${song.header.title}`;
    }
    id = safeFolderName(id);
    invalidate(id);
    for (const it of items) await idbPut(`${id}/${it.name}`, it.file);
    count++;
  }
  return count;
}

/** Read a DataTransfer (drag-drop) including dropped directories, then store. */
export async function addDroppedItems(dt: DataTransfer): Promise<number> {
  const files: File[] = [];
  const paths: string[] = [];
  const walk = async (e: FileSystemEntry): Promise<void> => {
    if (e.isFile) {
      const f = await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej));
      files.push(f);
      paths.push(e.fullPath.replace(/^\//, ""));
    } else if (e.isDirectory) {
      const reader = (e as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const c of batch) await walk(c);
      }
    }
  };
  const entries = Array.from(dt.items)
    .map((it) => it.webkitGetAsEntry?.())
    .filter((e): e is FileSystemEntry => !!e);
  if (entries.length) for (const e of entries) await walk(e);
  else for (const f of Array.from(dt.files)) (files.push(f), paths.push(f.name));
  return addWebFiles(files, paths);
}

function pickDirectory(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    (input as HTMLInputElement & { webkitdirectory: boolean }).webkitdirectory = true;
    input.style.display = "none";
    let done = false;
    const finish = (files: File[]) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => finish(Array.from(input.files ?? [])));
    input.addEventListener("cancel", () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

/* ------------------------------------------------------------- platform */

const SETTINGS_PREFIX = "karaokey.";

export const webPlatform: Platform = {
  kind: "web",

  async listSongs() {
    const stored = await storedSongs();
    const ids = new Set([...FIXTURES.keys(), ...stored.keys()]);
    const out: SongEntry[] = [];
    for (const id of ids) {
      try {
        out.push(await loadEntry(id, stored.get(id)));
      } catch (e) {
        console.warn("[platform/web] skipping song", id, e);
      }
    }
    return sortEntries(out);
  },

  async getSong(id) {
    return loadEntry(id);
  },

  async saveSong(entry) {
    if (!hasIdb()) throw new Error("Saving needs IndexedDB");
    const chart = CHART_KEY.get(entry.id) ?? "song.txt";
    await idbPut(`${entry.id}/${chart}`, new Blob([writeUltraStar(entry.song)], { type: "text/plain" }));
    const meta = { ...(entry.meta ?? {}), edited: true };
    await idbPut(`${entry.id}/meta.json`, new Blob([JSON.stringify(meta, null, 2)], { type: "application/json" }));
    if (entry.analysis)
      await idbPut(`${entry.id}/analysis.json`, new Blob([JSON.stringify(entry.analysis)], { type: "application/json" }));
    // keep all other fixture files reachable: fileUrl falls back to fixture urls
    invalidate(entry.id);
  },

  fileUrl,

  async readFile(entry, relName) {
    if (hasIdb()) {
      const b = await idbGet(`${entry.id}/${relName}`);
      if (b) return b.arrayBuffer();
    }
    const f = FIXTURES.get(entry.id)?.files.get(relName);
    if (f?.text !== undefined) return new TextEncoder().encode(f.text).buffer as ArrayBuffer;
    if (f?.url) return (await fetch(f.url)).arrayBuffer();
    throw new Error(`File not found: ${relName}`);
  },

  async addFolder() {
    const files = await pickDirectory();
    if (!files.length) return 0;
    return addWebFiles(files);
  },

  async analyzerStatus(): Promise<AnalyzerStatus> {
    return { installed: false, message: NO_ANALYZER };
  },
  async setupAnalyzer(onLog) {
    onLog(NO_ANALYZER);
    throw new Error(NO_ANALYZER);
  },
  async startImport(req: ImportRequest, onProgress: (p: ImportProgress) => void): Promise<string> {
    if (webSunoMock() && req.sunoUrl) return mockStartImport(req, onProgress);
    throw new Error(NO_ANALYZER);
  },
  // Suno lookups / cancel only exist with the Playwright mock (see suno-web.ts)
  ...(webSunoMock() ? { sunoInfo: mockSunoInfo, sunoResolve: mockSunoResolve, cancelImport: cancelMockImport } : {}),
  async repitch() {
    throw new Error(NO_ANALYZER);
  },
  async sunoSignIn(): Promise<string> {
    throw new Error(SUNO_SIGN_IN_DESKTOP_ONLY);
  },

  async getSetting<T>(key: string, fallback: T): Promise<T> {
    try {
      const v = localStorage.getItem(SETTINGS_PREFIX + key);
      return v === null ? fallback : (JSON.parse(v) as T);
    } catch {
      return fallback;
    }
  },
  async setSetting<T>(key: string, value: T) {
    localStorage.setItem(SETTINGS_PREFIX + key, JSON.stringify(value));
  },

  async setFullscreen(on) {
    try {
      if (on && !document.fullscreenElement) await document.documentElement.requestFullscreen();
      if (!on && document.fullscreenElement) await document.exitFullscreen();
    } catch (e) {
      console.warn("[platform/web] fullscreen", e);
    }
  },

  async libraryDir() {
    return "Browser storage (IndexedDB)";
  },
  async openLibraryDir() {
    /* nothing to open in a browser */
  },
  guests: createWebGuests(),
  phoneMics: createWebPhoneMics(),
  recordings: createWebRecordings(),
  updates: createWebUpdates(),
};
