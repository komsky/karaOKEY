import type { SongEntry } from "../chart/types";

/** The library store is W1's `useLibrary` (src/library); re-exported under the shell's name. */
export { useLibrary as useLibraryStore, filterSongs } from "../library";

/** total length estimate (seconds) from chart or analysis */
export function songDuration(e: SongEntry): number {
  if (e.analysis?.durationSec) return e.analysis.durationSec;
  let end = 0;
  for (const t of e.song.tracks) {
    const last = t.lines[t.lines.length - 1];
    if (last) end = Math.max(end, last.end);
  }
  return end > 0 ? end + 8 : 0;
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
