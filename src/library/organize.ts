/**
 * Library organisation, pure logic (no React, no platform): favourites, playlists, play history,
 * filter chips and sort orders. The persisted store lives in src/state/libraryPrefs.ts.
 */
import type { SongEntry } from "../chart/types";

export type SortKey = "recent" | "mostSung" | "bestScore" | "title" | "artist";
export const SORT_KEYS: SortKey[] = ["recent", "mostSung", "bestScore", "title", "artist"];

export type FilterKey = "duets" | "pl" | "en" | "neverSung" | "needsReview" | "favourites";
export const FILTER_KEYS: FilterKey[] = ["favourites", "duets", "pl", "en", "neverSung", "needsReview"];

export interface Playlist {
  id: string;
  name: string;
  /** song ids, in play order (duplicates not allowed) */
  songIds: string[];
  createdAt: number;
}

/** Per-song play stats. `recent` = epoch ms of the latest plays (newest last, capped). */
export interface PlayStat {
  plays: number;
  lastAt: number;
  recent: number[];
}
export type PlayHistory = Record<string, PlayStat>;

/** What sort/filter needs to know besides the songs themselves. */
export interface SongFacts {
  favourites: ReadonlySet<string>;
  history: PlayHistory;
  /** best score per song id (high scores) */
  best: Record<string, number | undefined>;
}

export const RECENT_CAP = 20;
/** "Tonight" = the last 10 hours. */
export const TONIGHT_MS = 10 * 3600_000;

/* ------------------------------------------------------------------ language */

const PL_WORDS = /(?<!\p{L})(w|nie|się|jest|na|że|jak|mnie|ty|ja|do|co|tak|mój|moja|serce|noc)(?!\p{L})/gu;
const EN_WORDS = /(?<!\p{L})(the|and|you|i'm|my|me|is|of|in|it|your|love|night|we|to|don't|baby)(?!\p{L})/gu;
const langCache = new WeakMap<SongEntry, "pl" | "en" | undefined>();

/** Normalise a #LANGUAGE value ("Polish", "polski", "pl", "English", "eng"...). */
export function normLanguage(v: string | undefined): "pl" | "en" | undefined {
  const s = (v ?? "").trim().toLowerCase();
  if (!s) return undefined;
  if (/^(pl|pol|polish|polski|polska)\b/.test(s)) return "pl";
  if (/^(en|eng|english|angielski)\b/.test(s)) return "en";
  return undefined;
}

/** Guess from the lyrics: Polish letters / common words vs English common words. */
export function guessLanguage(lyrics: string): "pl" | "en" | undefined {
  const s = lyrics.toLowerCase();
  if (s.length < 12) return undefined;
  const plLetters = (s.match(/[ąćęłńóśźż]/g) ?? []).length;
  const pl = plLetters * 2 + (s.match(PL_WORDS) ?? []).length;
  const en = (s.match(EN_WORDS) ?? []).length;
  if (pl === 0 && en === 0) return undefined;
  return pl > en ? "pl" : "en";
}

/** Song language: #LANGUAGE header, else the lyrics. */
export function songLanguage(e: SongEntry): "pl" | "en" | undefined {
  if (langCache.has(e)) return langCache.get(e);
  let l = normLanguage(e.song.header.language);
  if (!l) {
    const lyrics = (e.song.tracks[0]?.lines ?? [])
      .slice(0, 24)
      .map((ln) => ln.notes.map((n) => n.text.replace(/~/g, "")).join(""))
      .join(" ");
    l = guessLanguage(lyrics);
  }
  langCache.set(e, l);
  return l;
}

/* ------------------------------------------------------------------ filters */

export const isDuetEntry = (e: SongEntry) => e.song.tracks.length >= 2;
export const timesSung = (id: string, f: SongFacts) => f.history[id]?.plays ?? 0;
export const neverSung = (id: string, f: SongFacts) => timesSung(id, f) === 0 && !f.best[id];

/**
 * Apply filter chips. Chips AND together, except the language chips which OR with each other
 * (Polish + English = songs in either language).
 */
export function applyFilters(songs: SongEntry[], filters: readonly FilterKey[], facts: SongFacts): SongEntry[] {
  if (!filters.length) return songs;
  const on = new Set(filters);
  const langs = (["pl", "en"] as const).filter((l) => on.has(l));
  return songs.filter((e) => {
    if (on.has("favourites") && !facts.favourites.has(e.id)) return false;
    if (on.has("duets") && !isDuetEntry(e)) return false;
    if (on.has("needsReview") && e.status !== "needs-review") return false;
    if (on.has("neverSung") && !neverSung(e.id, facts)) return false;
    if (langs.length) {
      const l = songLanguage(e);
      if (!l || !langs.includes(l)) return false;
    }
    return true;
  });
}

/** Count how many songs each chip would leave (on top of the other active chips). */
export function filterCounts(songs: SongEntry[], filters: readonly FilterKey[], facts: SongFacts): Record<FilterKey, number> {
  const out = {} as Record<FilterKey, number>;
  for (const k of FILTER_KEYS) {
    const others = filters.filter((f) => f !== k && !(isLang(k) && isLang(f)));
    out[k] = applyFilters(songs, [...others, k], facts).length;
  }
  return out;
}
const isLang = (k: FilterKey) => k === "pl" || k === "en";

/* ------------------------------------------------------------------ sort */

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const title = (e: SongEntry) => e.song.header.title;
const artist = (e: SongEntry) => e.song.header.artist;

export function sortSongs(list: SongEntry[], key: SortKey, facts: SongFacts): SongEntry[] {
  const s = list.slice();
  const byTitle = (x: SongEntry, y: SongEntry) => collator.compare(title(x), title(y)) || collator.compare(artist(x), artist(y));
  switch (key) {
    case "title":
      return s.sort(byTitle);
    case "artist":
      return s.sort((x, y) => collator.compare(artist(x), artist(y)) || byTitle(x, y));
    case "mostSung":
      return s.sort((x, y) => timesSung(y.id, facts) - timesSung(x.id, facts) || (facts.history[y.id]?.lastAt ?? 0) - (facts.history[x.id]?.lastAt ?? 0) || byTitle(x, y));
    case "bestScore":
      return s.sort((x, y) => (facts.best[y.id] ?? -1) - (facts.best[x.id] ?? -1) || byTitle(x, y));
    case "recent":
    default:
      return s.sort((x, y) => (y.meta?.importedAt ?? "").localeCompare(x.meta?.importedAt ?? "") || byTitle(x, y));
  }
}

/* ------------------------------------------------------------------ history */

/** Record one play (returns a new history object). */
export function recordPlay(h: PlayHistory, songId: string, at: number): PlayHistory {
  const prev = h[songId];
  const recent = [...(prev?.recent ?? []), at].slice(-RECENT_CAP);
  return { ...h, [songId]: { plays: (prev?.plays ?? 0) + 1, lastAt: at, recent } };
}

/** Songs played most recently, newest first. */
export function continueRow(songs: SongEntry[], h: PlayHistory, limit = 12): SongEntry[] {
  return songs
    .filter((e) => h[e.id]?.lastAt)
    .sort((a, b) => h[b.id]!.lastAt - h[a.id]!.lastAt)
    .slice(0, limit);
}

/** Plays within the last `TONIGHT_MS`, most first (ties: most recent first). */
export function mostSungTonight(songs: SongEntry[], h: PlayHistory, now: number, limit = 12): { entry: SongEntry; plays: number }[] {
  const since = now - TONIGHT_MS;
  return songs
    .map((entry) => ({ entry, plays: (h[entry.id]?.recent ?? []).filter((t) => t >= since).length }))
    .filter((x) => x.plays > 0)
    .sort((a, b) => b.plays - a.plays || (h[b.entry.id]?.lastAt ?? 0) - (h[a.entry.id]?.lastAt ?? 0))
    .slice(0, limit);
}

/* ------------------------------------------------------------------ favourites */

export function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

/* ------------------------------------------------------------------ playlists */

export function newPlaylistId(now = Date.now()): string {
  return "pl-" + now.toString(36) + Math.random().toString(36).slice(2, 6);
}

export function createPlaylist(list: Playlist[], name: string, id = newPlaylistId(), now = Date.now()): Playlist[] {
  return [...list, { id, name: uniqueName(list, name.trim() || "Playlist"), songIds: [], createdAt: now }];
}

/** "Name", "Name 2", "Name 3"... so two playlists never share a name. */
export function uniqueName(list: Playlist[], name: string, exceptId?: string): string {
  const taken = new Set(list.filter((p) => p.id !== exceptId).map((p) => p.name.toLocaleLowerCase()));
  if (!taken.has(name.toLocaleLowerCase())) return name;
  for (let i = 2; ; i++) if (!taken.has(`${name} ${i}`.toLocaleLowerCase())) return `${name} ${i}`;
}

export function renamePlaylist(list: Playlist[], id: string, name: string): Playlist[] {
  const n = name.trim();
  if (!n) return list;
  return list.map((p) => (p.id === id ? { ...p, name: uniqueName(list, n, id) } : p));
}

export function deletePlaylist(list: Playlist[], id: string): Playlist[] {
  return list.filter((p) => p.id !== id);
}

export function addToPlaylist(list: Playlist[], id: string, songId: string): Playlist[] {
  return list.map((p) => (p.id === id && !p.songIds.includes(songId) ? { ...p, songIds: [...p.songIds, songId] } : p));
}

export function removeFromPlaylist(list: Playlist[], id: string, songId: string): Playlist[] {
  return list.map((p) => (p.id === id ? { ...p, songIds: p.songIds.filter((s) => s !== songId) } : p));
}

/** Move a song within a playlist by `delta` places (clamped). */
export function moveInPlaylist(list: Playlist[], id: string, songId: string, delta: number): Playlist[] {
  return list.map((p) => {
    if (p.id !== id) return p;
    const i = p.songIds.indexOf(songId);
    if (i < 0) return p;
    const j = Math.max(0, Math.min(p.songIds.length - 1, i + delta));
    if (i === j) return p;
    const ids = p.songIds.slice();
    ids.splice(i, 1);
    ids.splice(j, 0, songId);
    return { ...p, songIds: ids };
  });
}

/** Playlist songs in playlist order (missing songs skipped). */
export function playlistSongs(p: Playlist, songs: SongEntry[]): SongEntry[] {
  const byId = new Map(songs.map((s) => [s.id, s]));
  return p.songIds.map((id) => byId.get(id)).filter((e): e is SongEntry => !!e);
}

/* ------------------------------------------------------------------ sanitising persisted values */

export function sanitizePlaylists(v: unknown): Playlist[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((p): p is Playlist => !!p && typeof p.id === "string" && typeof p.name === "string")
    .map((p) => ({
      id: p.id,
      name: p.name,
      songIds: Array.isArray(p.songIds) ? [...new Set(p.songIds.filter((s): s is string => typeof s === "string"))] : [],
      createdAt: typeof p.createdAt === "number" ? p.createdAt : 0,
    }));
}

export function sanitizeHistory(v: unknown): PlayHistory {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: PlayHistory = {};
  for (const [k, s] of Object.entries(v as Record<string, Partial<PlayStat>>)) {
    if (!s || typeof s.plays !== "number") continue;
    out[k] = {
      plays: s.plays,
      lastAt: typeof s.lastAt === "number" ? s.lastAt : 0,
      recent: Array.isArray(s.recent) ? s.recent.filter((t): t is number => typeof t === "number").slice(-RECENT_CAP) : [],
    };
  }
  return out;
}

export function sanitizeIds(v: unknown): string[] {
  return Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === "string"))] : [];
}
