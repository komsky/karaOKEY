/**
 * Library store (zustand). UI: `const songs = useLibrary(s => s.filtered())` or `useFilteredSongs()`.
 * Owned by W1.
 */
import { create } from "zustand";
import { useMemo } from "react";
import type { SongEntry } from "../chart/types";
import { listSongsProgressive, platform } from "../platform";
import { searchKey } from "../platform/common";
import { stressCount, makeStressSongs, installStressRedirects } from "./stress";

export * from "./organize";

/** Timings for the library (also on `window.__karaokeyPerf` for e2e / perf checks). */
export const libraryPerf: {
  listSongsMs?: number;
  listSongsDoneAt?: number;
  /** desktop: time until the first screenful of songs was parsed and shown */
  firstSongsMs?: number;
  songs?: number;
  stress?: number;
} = {};
if (typeof window !== "undefined") (window as unknown as { __karaokeyPerf?: object }).__karaokeyPerf = libraryPerf;

/**
 * platform.listSongs(), plus the `?stress=N` virtual songs in web mode (see stress.ts).
 * `onPartial` (desktop): the first screenful of parsed songs, then the growing list.
 */
async function loadSongs(onPartial?: (soFar: SongEntry[]) => void): Promise<SongEntry[]> {
  const t0 = performance.now();
  let songs = await listSongsProgressive(
    onPartial &&
      ((soFar) => {
        libraryPerf.firstSongsMs ??= Math.round((performance.now() - t0) * 10) / 10;
        onPartial(soFar);
      }),
  );
  const n = platform.kind === "web" ? stressCount() : 0;
  if (n > 0) {
    installStressRedirects(platform, (id) => useLibrary.getState().songs.find((s) => s.id === id));
    songs = [...songs, ...makeStressSongs(songs, n)];
  }
  libraryPerf.listSongsMs = Math.round((performance.now() - t0) * 10) / 10;
  libraryPerf.songs = songs.length;
  libraryPerf.stress = n;
  libraryPerf.listSongsDoneAt = performance.now();
  return songs;
}

export interface LibraryState {
  songs: SongEntry[];
  loading: boolean;
  error?: string;
  /** search text (title, artist, language, genre, lyrics) */
  query: string;
  /** reload from platform.listSongs() */
  refresh(): Promise<void>;
  setQuery(q: string): void;
  get(id: string): SongEntry | undefined;
  /** replace/insert one entry (after save, import, repitch) */
  upsert(entry: SongEntry): void;
  /** re-read one song from disk and upsert it */
  reload(id: string): Promise<SongEntry | undefined>;
  /** songs matching query */
  filtered(): SongEntry[];
}

const lyricsCache = new WeakMap<SongEntry, string>();
function haystack(e: SongEntry): string {
  let h = lyricsCache.get(e);
  if (h === undefined) {
    const hd = e.song.header;
    const lyrics = e.song.tracks[0]?.lines.map((l) => l.notes.map((n) => n.text.replace(/~/g, "")).join("")).join(" ") ?? "";
    h = searchKey([hd.title, hd.artist, hd.language, hd.genre, hd.year, e.id, lyrics].filter(Boolean).join(" \u0001 "));
    lyricsCache.set(e, h);
  }
  return h;
}

export function filterSongs(songs: SongEntry[], query: string): SongEntry[] {
  const terms = searchKey(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return songs;
  return songs.filter((s) => {
    const h = haystack(s);
    return terms.every((t) => h.includes(t));
  });
}

let inflight: Promise<void> | null = null;

export const useLibrary = create<LibraryState>((set, get) => ({
  songs: [],
  loading: false,
  query: "",
  refresh() {
    if (inflight) return inflight;
    set({ loading: true, error: undefined });
    // Progressive rendering only for the first load: a refresh keeps the old list until the new one is complete.
    const first = get().songs.length === 0;
    inflight = loadSongs(first ? (soFar) => set({ songs: soFar }) : undefined)
      .then((songs) => set({ songs, loading: false }))
      .catch((e) => set({ loading: false, error: e instanceof Error ? e.message : String(e) }))
      .finally(() => {
        inflight = null;
      });
    return inflight;
  },
  setQuery(query) {
    set({ query });
  },
  get(id) {
    return get().songs.find((s) => s.id === id);
  },
  upsert(entry) {
    const songs = get().songs.slice();
    const i = songs.findIndex((s) => s.id === entry.id);
    if (i >= 0) songs[i] = entry;
    else songs.push(entry);
    set({ songs });
  },
  async reload(id) {
    try {
      const e = await platform.getSong(id);
      get().upsert(e);
      return e;
    } catch {
      return undefined;
    }
  },
  filtered() {
    return filterSongs(get().songs, get().query);
  },
}));

/** Memoized filtered list hook. */
export function useFilteredSongs(): SongEntry[] {
  const songs = useLibrary((s) => s.songs);
  const query = useLibrary((s) => s.query);
  return useMemo(() => filterSongs(songs, query), [songs, query]);
}
