/**
 * UltraStar .txt parser / writer (format 1.0 / 1.1 / 1.2, see usdx.eu/format) + chart helpers.
 * Owned by W1. Times in the model are seconds; beats are kept for lossless round trip.
 */
import type { Line, Note, NoteKind, Song, SongHeader, Track } from "./types";

export * from "./types";

const KIND_BY_CHAR: Record<string, NoteKind> = {
  ":": "normal",
  "*": "golden",
  F: "freestyle",
  R: "rap",
  G: "rapGolden",
};
const CHAR_BY_KIND: Record<NoteKind, string> = {
  normal: ":",
  golden: "*",
  freestyle: "F",
  rap: "R",
  rapGolden: "G",
};

/* ------------------------------------------------------------------ text decoding */

/** Decode song.txt bytes: strips BOM, UTF-8 (strict) with fallback to Windows-1252 / latin-1. */
export function decodeText(bytes: ArrayBuffer | Uint8Array): string {
  let u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.length >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) u8 = u8.subarray(3);
  // UTF-16 BOMs
  if (u8.length >= 2 && u8[0] === 0xff && u8[1] === 0xfe) return new TextDecoder("utf-16le").decode(u8.subarray(2));
  if (u8.length >= 2 && u8[0] === 0xfe && u8[1] === 0xff) return new TextDecoder("utf-16be").decode(u8.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(u8);
  } catch {
    try {
      return new TextDecoder("windows-1252").decode(u8);
    } catch {
      let s = "";
      for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
      return s;
    }
  }
}

/* ------------------------------------------------------------------ beat <-> seconds */

/** seconds per UltraStar beat for a header bpm */
export function beatSec(bpm: number): number {
  return 60 / (bpm * 4);
}
export function beatToSec(header: Pick<SongHeader, "bpm" | "gap">, beat: number): number {
  return header.gap / 1000 + beat * beatSec(header.bpm);
}
export function secToBeat(header: Pick<SongHeader, "bpm" | "gap">, sec: number): number {
  return (sec - header.gap / 1000) / beatSec(header.bpm);
}

function parseNum(v: string): number {
  const n = parseFloat(v.trim().replace(",", "."));
  return Number.isFinite(n) ? n : NaN;
}

/* ------------------------------------------------------------------ parser */

const KNOWN_TAGS = new Set([
  "TITLE", "ARTIST", "VERSION", "LANGUAGE", "GENRE", "YEAR", "CREATOR", "BPM", "GAP",
  "MP3", "AUDIO", "VOCALS", "INSTRUMENTAL", "COVER", "BACKGROUND", "VIDEO",
  "PREVIEWSTART", "START", "END", "RELATIVE", "ENCODING", "P1", "P2", "DUETSINGERP1", "DUETSINGERP2",
]);

/** Parse an UltraStar song.txt (any of 0.x/1.0/1.1/1.2). Tolerates BOM, CRLF, stray whitespace. */
export function parseUltraStar(text: string): Song {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rawLines = text.split(/\r\n|\r|\n/);

  const tags: Record<string, string> = {};
  const extra: Record<string, string> = {};
  let i = 0;
  for (; i < rawLines.length; i++) {
    const l = rawLines[i].trim();
    if (l === "") continue;
    if (!l.startsWith("#")) break;
    const colon = l.indexOf(":");
    if (colon < 0) continue;
    const key = l.slice(1, colon).trim().toUpperCase();
    const val = l.slice(colon + 1).trim();
    if (KNOWN_TAGS.has(key)) tags[key] = val;
    else extra[key] = val;
  }

  const bpm = parseNum(tags.BPM ?? "");
  const gap = parseNum(tags.GAP ?? "0");
  const header: SongHeader = {
    title: tags.TITLE ?? "",
    artist: tags.ARTIST ?? "",
    bpm: Number.isFinite(bpm) && bpm > 0 ? bpm : 300,
    gap: Number.isFinite(gap) ? gap : 0,
  };
  if (tags.VERSION) header.version = tags.VERSION;
  if (tags.LANGUAGE) header.language = tags.LANGUAGE;
  if (tags.GENRE) header.genre = tags.GENRE;
  if (tags.YEAR) header.year = tags.YEAR;
  if (tags.CREATOR) header.creator = tags.CREATOR;
  const audio = tags.AUDIO || tags.MP3;
  if (audio) header.audio = audio;
  if (tags.VOCALS) header.vocals = tags.VOCALS;
  if (tags.INSTRUMENTAL) header.instrumental = tags.INSTRUMENTAL;
  if (tags.COVER) header.cover = tags.COVER;
  if (tags.BACKGROUND) header.background = tags.BACKGROUND;
  if (tags.VIDEO) header.video = tags.VIDEO;
  const num = (k: string) => {
    if (tags[k] === undefined) return undefined;
    const n = parseNum(tags[k]);
    return Number.isFinite(n) ? n : undefined;
  };
  header.previewStart = num("PREVIEWSTART");
  header.start = num("START");
  header.end = num("END");
  for (const k of ["previewStart", "start", "end"] as const) if (header[k] === undefined) delete header[k];
  if (Object.keys(extra).length) header.extra = extra;

  const relative = /^(yes|true|1)$/i.test(tags.RELATIVE ?? "");
  const p1Name = tags.P1 || tags.DUETSINGERP1;
  const p2Name = tags.P2 || tags.DUETSINGERP2;

  // body
  type Building = { lines: Note[][] };
  const tracks: Building[] = [{ lines: [[]] }];
  let active: number[] = [0];
  let duet = false;
  let offset = 0; // relative mode
  const ensure = (idx: number) => {
    while (tracks.length <= idx) tracks.push({ lines: [[]] });
  };

  const noteRe = /^([:*FRG])\s*(-?\d+)\s+(-?\d+)\s+(-?\d+)(?:\s(.*))?$/;
  for (; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const l = raw.replace(/^\s+/, "");
    if (l === "") continue;
    const c = l[0];
    if (c === "E" && l.trim() === "E") break;
    if (c === "P" && /^P\s*\d+\s*$/.test(l)) {
      const n = parseInt(l.slice(1).trim(), 10);
      duet = true;
      offset = 0;
      if (n === 3) {
        ensure(1);
        active = [0, 1];
      } else {
        ensure(n - 1);
        active = [Math.max(0, n - 1)];
      }
      continue;
    }
    if (c === "-") {
      const parts = l.slice(1).trim().split(/\s+/).filter(Boolean).map((s) => parseInt(s, 10));
      for (const t of active) {
        const tl = tracks[t].lines;
        if (tl[tl.length - 1].length) tl.push([]);
      }
      if (relative) offset += parts.length > 1 ? parts[1] : parts[0] || 0;
      continue;
    }
    if (c === "#") continue;
    const mm = noteRe.exec(l.replace(/[\t]+$/, ""));
    if (!mm) continue;
    const kind = KIND_BY_CHAR[mm[1]];
    const beat = parseInt(mm[2], 10) + (relative ? offset : 0);
    const beats = parseInt(mm[3], 10);
    const pitch = parseInt(mm[4], 10) + 60;
    const textPart = mm[5] ?? "";
    const note: Note = {
      start: beatToSec(header, beat),
      duration: beats * beatSec(header.bpm),
      pitch,
      text: textPart,
      kind,
      beat,
      beats,
    };
    for (const t of active) {
      const tl = tracks[t].lines;
      tl[tl.length - 1].push(active.length > 1 ? { ...note } : note);
    }
  }

  const outTracks: Track[] = tracks.map((b, idx) => ({
    name: idx === 0 ? p1Name || "P1" : idx === 1 ? p2Name || "P2" : `P${idx + 1}`,
    lines: b.lines.filter((ns) => ns.length).map(makeLine),
  }));
  if (!duet && outTracks.length === 1 && !p1Name) outTracks[0].name = "P1";
  delete header.extra?.RELATIVE;
  return { header, tracks: outTracks.filter((t, idx) => idx === 0 || t.lines.length) };
}

function makeLine(notes: Note[]): Line {
  const sorted = notes; // keep file order
  let start = Infinity;
  let end = -Infinity;
  for (const n of sorted) {
    start = Math.min(start, n.start);
    end = Math.max(end, n.start + n.duration);
  }
  return { notes: sorted, start, end };
}

/** Recompute line start/end from its notes (call after editing notes). */
export function refreshLine(line: Line): Line {
  const l = makeLine(line.notes);
  line.start = l.start;
  line.end = l.end;
  return line;
}

/* ------------------------------------------------------------------ writer */

function fmtNum(n: number): string {
  return String(Math.round(n * 1000) / 1000);
}

/**
 * Pick the beat for a note: keep stored beat if it still matches start seconds (within half a beat),
 * otherwise derive it from seconds using header bpm/gap.
 */
function noteBeats(header: SongHeader, n: Note): { beat: number; beats: number } {
  const bs = beatSec(header.bpm);
  let beat: number;
  if (n.beat !== undefined && Math.abs(beatToSec(header, n.beat) - n.start) < bs / 2) beat = n.beat;
  else beat = Math.round(secToBeat(header, n.start));
  let beats: number;
  if (n.beats !== undefined && Math.abs(n.beats * bs - n.duration) < bs / 2) beats = n.beats;
  else beats = Math.round((n.start + n.duration - beatToSec(header, beat)) / bs);
  if (n.kind !== "freestyle") beats = Math.max(1, beats);
  else beats = Math.max(0, beats);
  return { beat, beats };
}

/** Serialize to UltraStar 1.2.0 (absolute beats, UTF-8, LF line endings, trailing "E"). */
export function writeUltraStar(song: Song): string {
  const h = song.header;
  const out: string[] = [];
  const tag = (k: string, v: string | number | undefined) => {
    if (v === undefined || v === "") return;
    out.push(`#${k}:${typeof v === "number" ? fmtNum(v) : v}`);
  };
  tag("VERSION", "1.2.0");
  tag("TITLE", h.title);
  tag("ARTIST", h.artist);
  tag("LANGUAGE", h.language);
  tag("GENRE", h.genre);
  tag("YEAR", h.year);
  tag("CREATOR", h.creator);
  tag("AUDIO", h.audio);
  tag("MP3", h.audio); // for pre-1.1 players
  tag("VOCALS", h.vocals);
  tag("INSTRUMENTAL", h.instrumental);
  tag("COVER", h.cover);
  tag("BACKGROUND", h.background);
  tag("VIDEO", h.video);
  tag("BPM", h.bpm);
  tag("GAP", h.gap);
  tag("START", h.start);
  tag("END", h.end);
  tag("PREVIEWSTART", h.previewStart);
  const duet = song.tracks.length > 1;
  if (duet) {
    tag("P1", song.tracks[0].name);
    tag("P2", song.tracks[1].name);
  }
  for (const [k, v] of Object.entries(h.extra ?? {})) {
    if (k === "RELATIVE" || k === "ENCODING") continue;
    out.push(`#${k}:${v}`);
  }

  song.tracks.forEach((track, ti) => {
    if (duet) out.push(`P${ti + 1}`);
    const lines = track.lines.filter((l) => l.notes.length);
    let prevEnd = -Infinity;
    lines.forEach((line, li) => {
      const conv = line.notes.map((n) => ({ n, ...noteBeats(h, n) }));
      if (li > 0) {
        const nextStart = Math.min(...conv.map((c) => c.beat));
        out.push(`- ${Math.min(prevEnd, nextStart)}`);
      }
      for (const { n, beat, beats } of conv) {
        out.push(`${CHAR_BY_KIND[n.kind] ?? ":"} ${beat} ${beats} ${Math.round(n.pitch) - 60} ${n.text}`);
      }
      prevEnd = Math.max(...conv.map((c) => c.beat + c.beats));
    });
  });
  out.push("E");
  return out.join("\n") + "\n";
}

/* ------------------------------------------------------------------ helpers */

/** All notes of a track, in order. */
export function allNotes(track: Track): Note[] {
  return track.lines.flatMap((l) => l.notes);
}

/** Display text of a line ("~" continuation markers removed). */
export function lineText(line: Line): string {
  return line.notes
    .map((n) => n.text.replace(/~/g, ""))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/** End of the last note in any track (seconds); #END if it is later. */
export function songDuration(song: Song): number {
  let end = 0;
  for (const t of song.tracks) for (const l of t.lines) end = Math.max(end, l.end);
  if (song.header.end) end = Math.max(end, song.header.end / 1000);
  return end;
}

const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
/** 60 -> "C4", 69 -> "A4" */
export function midiToName(midi: number): string {
  const m = Math.round(midi);
  return NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
}
export function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}
export function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

export function cloneSong(song: Song): Song {
  return typeof structuredClone === "function" ? structuredClone(song) : JSON.parse(JSON.stringify(song));
}

/**
 * Return a copy whose header bpm is `bpm` (else header bpm; if that is missing/invalid, 500 => 1 beat = 30 ms)
 * and whose notes get beat/beats recomputed from their seconds. Use for analyzer/editor-made songs.
 */
export function quantizeSongToBpm(song: Song, bpm?: number): Song {
  const s = cloneSong(song);
  let b = bpm ?? s.header.bpm;
  if (!Number.isFinite(b) || b <= 0) b = 500; // 15/500 = 30 ms per beat
  s.header.bpm = b;
  if (!Number.isFinite(s.header.gap)) s.header.gap = 0;
  const firstStart = Math.min(...s.tracks.flatMap((t) => allNotes(t).map((n) => n.start)), Infinity);
  if (Number.isFinite(firstStart) && firstStart < s.header.gap / 1000) s.header.gap = Math.floor(firstStart * 1000);
  const bs = beatSec(b);
  for (const t of s.tracks)
    for (const l of t.lines) {
      for (const n of l.notes) {
        const beat = Math.round(secToBeat(s.header, n.start));
        const end = Math.round(secToBeat(s.header, n.start + n.duration));
        n.beat = beat;
        n.beats = Math.max(n.kind === "freestyle" ? 0 : 1, end - beat);
        n.start = beatToSec(s.header, beat);
        n.duration = n.beats * bs;
      }
      refreshLine(l);
    }
  return s;
}

/** Build a Line from notes (sets start/end). */
export function lineFromNotes(notes: Note[], section?: string): Line {
  const l = makeLine(notes);
  if (section) l.section = section;
  return l;
}
