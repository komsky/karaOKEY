/**
 * Desktop library scan (`scan_library`, src-tauri/src/library_index.rs): one IPC call returns every
 * song folder with its raw chart / analysis / meta texts; this turns them into SongEntry objects.
 * Pure (no Tauri imports) so it runs in tests and in scan.worker.ts.
 */
import type { SongEntry } from "../chart/types";
import { basename, buildEntry, searchKey } from "./common";

/** One song folder as `scan_library` returns it (camelCase). */
export interface ScannedSong {
  dir: string;
  /** chart file name in `dir` */
  chart: string;
  songTxt: string;
  /** newest file mtime, ms epoch */
  mtime: number;
  analysisJson?: string;
  metaJson?: string;
  /** absolute path of the #COVER file when it exists */
  coverPath?: string;
  audioFiles?: string[];
}

export interface ScanStats {
  dirs: number;
  songs: number;
  read: number;
  cached: number;
  ms: number;
  threads: number;
}

export interface ScanResult {
  songs: ScannedSong[];
  stats: ScanStats;
}

/** Parse one scanned folder (cover URL is added by the caller: it needs convertFileSrc). */
export function scannedToEntry(s: ScannedSong): SongEntry {
  return buildEntry({ id: basename(s.dir), folder: s.dir, txt: s.songTxt, analysisJson: s.analysisJson, metaJson: s.metaJson });
}

/** Parse many; folders that fail are skipped (and logged), like the old per-song loop. */
export function parseScanned(list: ScannedSong[]): SongEntry[] {
  const out: SongEntry[] = [];
  for (const s of list) {
    try {
      out.push(scannedToEntry(s));
    } catch (e) {
      console.warn("[platform] skipping song", s.dir, e);
    }
  }
  return out;
}

const TAG_RE = { ARTIST: /^#ARTIST:[ \t]*(.*?)[ \t]*\r?$/im, TITLE: /^#TITLE:[ \t]*(.*?)[ \t]*\r?$/im };
const headerTag = (txt: string | undefined, tag: keyof typeof TAG_RE): string =>
  TAG_RE[tag].exec(typeof txt === "string" ? txt.slice(0, 4096) : "")?.[1] ?? "";

/**
 * Put scanned folders in (about) the order the library shows them, artist then title, using only
 * the header tags, so the first batch parsed is the first screenful. sortEntries() still runs on
 * the parsed result.
 */
export function orderForDisplay(list: ScannedSong[]): ScannedSong[] {
  const key = new Map<ScannedSong, [string, string]>();
  for (const s of list) key.set(s, [searchKey(headerTag(s.songTxt, "ARTIST")), searchKey(headerTag(s.songTxt, "TITLE") || basename(s.dir))]);
  return list.slice().sort((a, b) => {
    const ka = key.get(a)!;
    const kb = key.get(b)!;
    return ka[0].localeCompare(kb[0]) || ka[1].localeCompare(kb[1]);
  });
}

/** Give the event loop a turn (scheduler.yield when available, else a MessageChannel task). */
export function yieldToMain(): Promise<void> {
  const sch = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (sch?.yield) return sch.yield();
  if (typeof MessageChannel === "undefined") return new Promise((r) => setTimeout(r, 0));
  return new Promise((r) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      r();
    };
    ch.port2.postMessage(null);
  });
}

/** Songs parsed before the first partial result (one screenful of cards at 4K). */
export const FIRST_BATCH = 60;
/** Main-thread budget per parse slice, ms. */
export const SLICE_MS = 8;

/**
 * Parse scanned folders on the main thread in slices of at most ~SLICE_MS, so no task is long:
 * the first FIRST_BATCH songs (display order) are parsed at once and handed to `onPartial`, then
 * the rest with a yield between slices, calling `onPartial` again as it grows.
 *
 * Why not a Web Worker: receiving 500 parsed songs from a worker (structured clone) costs the main
 * thread about as much as parsing them (src/library/parse-bench.test.ts; docs/performance.md).
 */
export async function parseScannedSliced(
  list: ScannedSong[],
  onEntry: (entry: SongEntry, s: ScannedSong) => void,
  onPartial?: (soFar: SongEntry[]) => void,
): Promise<SongEntry[]> {
  const ordered = orderForDisplay(list);
  const out: SongEntry[] = [];
  let i = 0;
  const one = (s: ScannedSong) => {
    try {
      const e = scannedToEntry(s);
      onEntry(e, s);
      out.push(e);
    } catch (err) {
      console.warn("[platform] skipping song", s.dir, err);
    }
  };
  for (; i < ordered.length && i < FIRST_BATCH; i++) one(ordered[i]);
  if (i < ordered.length) onPartial?.(out.slice());
  let lastPartial = performance.now();
  while (i < ordered.length) {
    await yieldToMain();
    const t0 = performance.now();
    while (i < ordered.length && performance.now() - t0 < SLICE_MS) one(ordered[i++]);
    // re-render the growing list a few times a second, not after every slice
    if (onPartial && i < ordered.length && performance.now() - lastPartial > 100) {
      onPartial(out.slice());
      lastPartial = performance.now();
    }
  }
  return out;
}
