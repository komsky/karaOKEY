import { useEffect } from "react";
import { create } from "zustand";
import { platform } from "../platform";
import type { SongEntry } from "../chart/types";

/** The library store is W1's `useLibrary` (src/library); re-exported under the shell's name. */
export { useLibrary as useLibraryStore, filterSongs } from "../library";

/**
 * Song length in seconds: analysis duration, else the real audio length once probed
 * (see `useSongDuration`), else the chart estimate (last line + 8 s).
 */
export function songDuration(e: SongEntry): number {
  if (e.analysis?.durationSec) return e.analysis.durationSec;
  const probed = useDurations.getState().secs[durationKey(e)];
  if (probed) return probed;
  return chartEstimate(e);
}

function chartEstimate(e: SongEntry): number {
  let end = 0;
  for (const t of e.song.tracks) {
    const last = t.lines[t.lines.length - 1];
    if (last) end = Math.max(end, last.end);
  }
  return end > 0 ? end + 8 : 0;
}

/* ---- real audio durations, read lazily from the file's metadata, cached per song id ---- */

const useDurations = create<{ secs: Record<string, number> }>(() => ({ secs: {} }));
const durationKey = (e: SongEntry) => `${e.id}\u0001${e.song.header.audio ?? e.song.header.instrumental ?? ""}`;
const probing = new Set<string>();
const waiting: (() => void)[] = [];
let active = 0;
const MAX_PROBES = 2;

function metadataDuration(url: string, timeoutMs = 10_000): Promise<number> {
  return new Promise((resolve) => {
    const a = new Audio();
    let done = false;
    const finish = (v: number) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      a.removeAttribute("src");
      try {
        a.load();
      } catch {
        /* ignore */
      }
      resolve(v);
    };
    const timer = setTimeout(() => finish(0), timeoutMs);
    a.preload = "metadata";
    a.muted = true;
    a.onloadedmetadata = () => finish(isFinite(a.duration) && a.duration > 0 ? a.duration : 0);
    a.onerror = () => finish(0);
    a.src = url;
  });
}

async function probe(e: SongEntry) {
  const key = durationKey(e);
  const rel = e.song.header.audio || e.song.header.instrumental;
  if (!rel || typeof Audio === "undefined") return;
  if (active >= MAX_PROBES) await new Promise<void>((r) => waiting.push(r));
  active++;
  try {
    const url = await platform.fileUrl(e, rel);
    const sec = await metadataDuration(url);
    if (sec > 0) useDurations.setState((s) => ({ secs: { ...s.secs, [key]: sec } }));
  } catch {
    /* keep the chart estimate */
  } finally {
    active--;
    waiting.shift()?.();
  }
}

/** Ask for the real audio length of a song (no-op if known, in flight, or covered by analysis). */
export function requestSongDuration(e: SongEntry) {
  if (e.analysis?.durationSec) return;
  const key = durationKey(e);
  if (probing.has(key) || useDurations.getState().secs[key]) return;
  probing.add(key);
  void probe(e);
}

/** Reactive song length: starts with the estimate, updates when the audio metadata has been read. */
export function useSongDuration(e: SongEntry | null | undefined): number {
  const probed = useDurations((s) => (e ? s.secs[durationKey(e)] : undefined));
  useEffect(() => {
    if (e) requestSongDuration(e);
  }, [e]);
  if (!e) return 0;
  if (e.analysis?.durationSec) return e.analysis.durationSec;
  return probed || chartEstimate(e);
}

export function fmtDuration(sec: number): string {
  if (!sec || !isFinite(sec)) return "--:--";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function isDuet(e: SongEntry) {
  return e.song.tracks.length >= 2;
}

/**
 * The song card focus should return to when the library shows again (after singing, editing,
 * or Esc from another tab). Set by the library on card focus and by flows that start a song.
 */
export const libraryFocus: { songId?: string } = {};
