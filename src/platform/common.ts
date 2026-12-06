/** Shared helpers for both platform implementations. Owned by W1. */
import { parseUltraStar } from "../chart";
import type { Analysis, Song, SongEntry, SongMeta } from "../chart/types";

/** words below this confidence make a song "needs-review" (until meta.edited) */
export const LOW_CONFIDENCE = 0.5;

export function songStatus(analysis?: Analysis, meta?: SongMeta): SongEntry["status"] {
  if (meta?.edited) return "ready";
  if (analysis?.words?.some((w) => w.confidence < LOW_CONFIDENCE)) return "needs-review";
  return "ready";
}

export function safeJson<T>(text: string | undefined | null): T | undefined {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

export function buildEntry(opts: {
  id: string;
  folder: string;
  txt: string;
  analysisJson?: string | null;
  metaJson?: string | null;
}): SongEntry {
  const song: Song = parseUltraStar(opts.txt);
  if (!song.header.title) song.header.title = opts.id;
  const analysis = safeJson<Analysis>(opts.analysisJson);
  const meta = safeJson<SongMeta>(opts.metaJson);
  const entry: SongEntry = { id: opts.id, folder: opts.folder, song, status: songStatus(analysis, meta) };
  if (analysis) entry.analysis = analysis;
  if (meta) entry.meta = meta;
  return entry;
}

/** Pick the chart file among a folder's file names: song.txt first, else first *.txt that isn't a readme/license. */
export function pickChartFile(names: string[]): string | undefined {
  const txt = names.filter((n) => n.toLowerCase().endsWith(".txt"));
  return (
    txt.find((n) => n.toLowerCase() === "song.txt") ??
    txt.find((n) => !/^(readme|license|licence|notes?)\b/i.test(n)) ??
    txt[0]
  );
}

export function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1];
}

/** Join path segments using the separator style of the first one (Windows-safe). */
export function joinPath(base: string, ...rest: string[]): string {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  let out = base.replace(/[\\/]+$/, "");
  for (const r of rest) out += sep + r.replace(/^[\\/]+/, "").replace(/[\\/]/g, sep);
  return out;
}

/** Make a string safe as a folder name on Windows. */
export function safeFolderName(s: string): string {
  return s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "").trim() || "Song";
}

/** case- and diacritic-insensitive search key */
export function searchKey(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ł/g, "l")
    .replace(/Ł/g, "L")
    .toLowerCase();
}

export function sortEntries(list: SongEntry[]): SongEntry[] {
  return list.sort(
    (a, b) =>
      searchKey(a.song.header.artist).localeCompare(searchKey(b.song.header.artist)) ||
      searchKey(a.song.header.title).localeCompare(searchKey(b.song.header.title)),
  );
}

export const NO_ANALYZER = "AI import needs the desktop app";
export const SUNO_SIGN_IN_DESKTOP_ONLY = "Sign in to Suno works only in the desktop app";
