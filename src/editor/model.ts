/**
 * KaraOKEY editor: pure edit model (W6).
 * Every operation takes an EditState and returns a NEW EditState (the input is never mutated),
 * so the UI can keep an unlimited undo/redo stack of snapshots and preview drags from a base state.
 * Times are seconds (song time), pitches MIDI, exactly like src/chart/types.ts.
 */
import type { AlignedWord, Analysis, Line, Note, NoteKind, Song } from "../chart/types";
import { parseUltraStar, writeUltraStar, refreshLine } from "../chart";

export interface NoteRef {
  line: number;
  note: number;
}

export interface EditState {
  song: Song;
  /** index of the track being edited (0 = P1) */
  track: number;
  /** selected notes, in song order */
  sel: NoteRef[];
}

/** shortest note the editor will create (seconds) */
export const MIN_DUR = 0.03;
/** "uncertain" threshold used by U (next uncertain) and the amber markers */
export const UNCERTAIN = 0.5;

/* ------------------------------------------------------------------ basics */

export function cloneSong(song: Song): Song {
  return typeof structuredClone === "function" ? structuredClone(song) : JSON.parse(JSON.stringify(song));
}

export function refKey(r: NoteRef): string {
  return `${r.line}:${r.note}`;
}

export function sameRef(a: NoteRef | null | undefined, b: NoteRef | null | undefined): boolean {
  return !!a && !!b && a.line === b.line && a.note === b.note;
}

export function linesOf(song: Song, track: number): Line[] {
  return song.tracks[track]?.lines ?? [];
}

export function getNote(song: Song, track: number, r: NoteRef): Note | undefined {
  return linesOf(song, track)[r.line]?.notes[r.note];
}

export function noteEnd(n: Note): number {
  return n.start + n.duration;
}

export function isUncertain(n: Note): boolean {
  return n.confidence !== undefined && n.confidence < UNCERTAIN;
}

export function lineHasUncertain(l: Line): boolean {
  return l.notes.some(isUncertain);
}

/** An edited note is trusted: confidence 1, and stale UltraStar beats are dropped so the writer re-derives them. */
export function touch(n: Note): void {
  n.confidence = 1;
  delete n.beat;
  delete n.beats;
}

function refresh(l: Line): void {
  let s = Infinity;
  let e = -Infinity;
  for (const n of l.notes) {
    s = Math.min(s, n.start);
    e = Math.max(e, n.start + n.duration);
  }
  l.start = l.notes.length ? s : 0;
  l.end = l.notes.length ? e : 0;
}

/** sort notes of every line by start, recompute line bounds, drop empty lines */
function finalize(song: Song, track: number): void {
  const t = song.tracks[track];
  if (!t) return;
  for (const l of t.lines) {
    l.notes.sort((a, b) => a.start - b.start);
    refresh(l);
  }
  t.lines = t.lines.filter((l) => l.notes.length > 0);
}

function locate(lines: Line[], objs: Note[]): NoteRef[] {
  const out: NoteRef[] = [];
  const want = new Set(objs);
  lines.forEach((l, li) =>
    l.notes.forEach((n, ni) => {
      if (want.has(n)) out.push({ line: li, note: ni });
    }),
  );
  return out;
}

/**
 * Generic edit: clones the song, hands the cloned note objects for `refs` to fn,
 * then re-sorts / re-bounds lines and recomputes the selection by object identity.
 */
function edit(
  st: EditState,
  refs: NoteRef[],
  fn: (notes: Note[], lines: Line[], song: Song) => Note[] | void,
): EditState {
  const song = cloneSong(st.song);
  const lines = linesOf(song, st.track);
  const objs = refs.map((r) => lines[r.line]?.notes[r.note]).filter((n): n is Note => !!n);
  const newSel = fn(objs, lines, song) ?? objs;
  finalize(song, st.track);
  return { ...st, song, sel: locate(song.tracks[st.track]?.lines ?? [], newSel) };
}

/** All note refs of the track, in song order. */
export function flatRefs(song: Song, track: number): NoteRef[] {
  const out: NoteRef[] = [];
  linesOf(song, track).forEach((l, li) => l.notes.forEach((_, ni) => out.push({ line: li, note: ni })));
  return out;
}

export function nextRef(song: Song, track: number, r: NoteRef, dir: 1 | -1): NoteRef | null {
  const lines = linesOf(song, track);
  let { line, note } = r;
  note += dir;
  while (line >= 0 && line < lines.length) {
    if (note >= 0 && note < lines[line].notes.length) return { line, note };
    line += dir;
    if (line < 0 || line >= lines.length) return null;
    note = dir > 0 ? 0 : lines[line].notes.length - 1;
  }
  return null;
}

/** Index of the line playing at time t (or the last one that started before t; 0 if none). */
export function lineAtTime(song: Song, track: number, t: number): number {
  const lines = linesOf(song, track);
  let best = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].start <= t) best = i;
    else break;
  }
  // between lines: prefer the upcoming one if it is closer than the previous end
  const cur = lines[best];
  const nxt = lines[best + 1];
  if (cur && nxt && t > cur.end && nxt.start - t < t - cur.end) return best + 1;
  return best;
}

/** Note under time t in the track, if any. */
export function noteAtTime(song: Song, track: number, t: number): NoteRef | null {
  const lines = linesOf(song, track);
  for (let li = 0; li < lines.length; li++) {
    const l = lines[li];
    if (t < l.start || t > l.end) continue;
    for (let ni = 0; ni < l.notes.length; ni++) {
      const n = l.notes[ni];
      if (t >= n.start && t < n.start + n.duration) return { line: li, note: ni };
    }
  }
  return null;
}

/** Next note with confidence < 0.5 after `from` (wraps around). */
export function nextUncertain(song: Song, track: number, from: NoteRef | null): NoteRef | null {
  const all = flatRefs(song, track);
  if (!all.length) return null;
  let startIdx = 0;
  if (from) {
    const i = all.findIndex((r) => sameRef(r, from));
    startIdx = i < 0 ? 0 : i + 1;
  }
  for (let k = 0; k < all.length; k++) {
    const r = all[(startIdx + k) % all.length];
    const n = getNote(song, track, r)!;
    if (isUncertain(n)) return r;
  }
  return null;
}

/* ------------------------------------------------------------------ note edits */

/** Move notes by dt seconds and dPitch semitones (group never goes before 0 s). */
export function moveNotes(st: EditState, refs: NoteRef[], dt: number, dPitch = 0): EditState {
  return edit(st, refs, (notes) => {
    if (!notes.length) return;
    const minStart = Math.min(...notes.map((n) => n.start));
    const d = Math.max(dt, -minStart);
    for (const n of notes) {
      n.start += d;
      n.pitch = Math.round(n.pitch + dPitch);
      touch(n);
    }
  });
}

/** Move one edge of each note by dt seconds (keeps at least MIN_DUR). */
export function resizeNotes(st: EditState, refs: NoteRef[], edge: "start" | "end", dt: number): EditState {
  return edit(st, refs, (notes) => {
    for (const n of notes) {
      const end = n.start + n.duration;
      if (edge === "start") {
        const s = Math.max(0, Math.min(n.start + dt, end - MIN_DUR));
        n.start = s;
        n.duration = end - s;
      } else {
        n.duration = Math.max(MIN_DUR, n.duration + dt);
      }
      touch(n);
    }
  });
}

/** Set absolute timing of a single note. */
export function setTiming(st: EditState, ref: NoteRef, start: number, duration: number): EditState {
  return edit(st, [ref], ([n]) => {
    if (!n) return;
    n.start = Math.max(0, start);
    n.duration = Math.max(MIN_DUR, duration);
    touch(n);
  });
}

export function setPitch(st: EditState, refs: NoteRef[], dPitch: number): EditState {
  return moveNotes(st, refs, 0, dPitch);
}

/** Toggle kind: if every selected note already has `kind`, they go back to normal. */
export function setKind(st: EditState, refs: NoteRef[], kind: NoteKind): EditState {
  return edit(st, refs, (notes) => {
    const all = notes.length > 0 && notes.every((n) => n.kind === kind);
    for (const n of notes) {
      n.kind = all ? "normal" : kind;
      touch(n);
    }
  });
}

export function setText(st: EditState, ref: NoteRef, text: string): EditState {
  return edit(st, [ref], ([n]) => {
    if (!n) return;
    n.text = text;
    touch(n);
  });
}

/** Split a note at time `at` (falls back to its middle). The right half becomes a "~" continuation. */
export function splitNote(st: EditState, ref: NoteRef, at?: number): EditState {
  return edit(st, [ref], ([n], lines) => {
    if (!n) return;
    const end = n.start + n.duration;
    let t = at ?? n.start + n.duration / 2;
    if (!(t > n.start + MIN_DUR && t < end - MIN_DUR)) t = n.start + n.duration / 2;
    if (n.duration < 2 * MIN_DUR) return [n];
    const trailing = /\s+$/.exec(n.text)?.[0] ?? "";
    const right: Note = { start: t, duration: end - t, pitch: n.pitch, text: "~" + trailing, kind: n.kind };
    touch(right);
    n.text = n.text.slice(0, n.text.length - trailing.length);
    n.duration = t - n.start;
    touch(n);
    const line = lines[ref.line];
    line.notes.splice(ref.note + 1, 0, right);
    return [n, right];
  });
}

/** Join a note with the next note of the same line (texts concatenated, "~" markers dropped). */
export function joinNext(st: EditState, ref: NoteRef): EditState {
  const line = linesOf(st.song, st.track)[ref.line];
  if (!line || ref.note + 1 >= line.notes.length) return st;
  return edit(st, [ref, { line: ref.line, note: ref.note + 1 }], ([a, b], lines) => {
    if (!a || !b) return;
    a.duration = Math.max(a.start + a.duration, b.start + b.duration) - a.start;
    const bText = b.text.replace(/^~/, "");
    a.text = a.text + bText;
    touch(a);
    const l = lines[ref.line];
    l.notes.splice(l.notes.indexOf(b), 1);
    return [a];
  });
}

export function deleteNotes(st: EditState, refs: NoteRef[]): EditState {
  return edit(st, refs, (notes, lines) => {
    const del = new Set(notes);
    for (const l of lines) l.notes = l.notes.filter((n) => !del.has(n));
    return [];
  });
}

/* ------------------------------------------------------------------ line breaks */

/**
 * Toggle a line break before `ref`: if the note starts a line, that line merges into the previous one;
 * otherwise the line is split so `ref` starts a new line.
 */
export function toggleBreakBefore(st: EditState, ref: NoteRef): EditState {
  return edit(st, [ref], ([n], lines) => {
    if (!n) return;
    const li = ref.line;
    if (ref.note === 0) {
      if (li === 0) return;
      lines[li - 1].notes.push(...lines[li].notes);
      lines.splice(li, 1);
    } else {
      const moved = lines[li].notes.splice(ref.note);
      lines.splice(li + 1, 0, { notes: moved, start: 0, end: 0 });
    }
  });
}

/**
 * Move the break at the START of `lineIdx` by `delta` notes:
 * -1 = the previous line's last note joins this line, +1 = this line's first note joins the previous line.
 * A donor line always keeps at least one note.
 */
export function moveLineBreak(st: EditState, lineIdx: number, delta: -1 | 1): EditState {
  const lines0 = linesOf(st.song, st.track);
  if (lineIdx <= 0 || lineIdx >= lines0.length) return st;
  if (delta < 0 && lines0[lineIdx - 1].notes.length < 2) return st;
  if (delta > 0 && lines0[lineIdx].notes.length < 2) return st;
  return edit(st, st.sel, (_sel, lines) => {
    const prev = lines[lineIdx - 1];
    const cur = lines[lineIdx];
    if (delta < 0) cur.notes.unshift(prev.notes.pop()!);
    else prev.notes.push(cur.notes.shift()!);
  });
}

/* ------------------------------------------------------------------ whole song */

/** Shift every note of every track by ms milliseconds (clamped so nothing goes below 0 s). */
export function shiftAll(st: EditState, ms: number): EditState {
  const song = cloneSong(st.song);
  const all = song.tracks.flatMap((t) => t.lines.flatMap((l) => l.notes));
  if (!all.length) return st;
  const minStart = Math.min(...all.map((n) => n.start));
  const d = Math.max(ms / 1000, -minStart);
  for (const n of all) {
    n.start += d;
    delete n.beat;
    delete n.beats;
  }
  for (const t of song.tracks) for (const l of t.lines) refresh(l);
  return { ...st, song };
}

/* ------------------------------------------------------------------ repeated chorus */

export function lineKey(l: Line): string {
  return l.notes
    .map((n) => n.text.replace(/~/g, ""))
    .join("")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Other lines of the track with identical lyrics and the same note count. */
export function findRepeats(song: Song, track: number, lineIdx: number): number[] {
  const lines = linesOf(song, track);
  const src = lines[lineIdx];
  if (!src) return [];
  const key = lineKey(src);
  if (!key) return [];
  const out: number[] = [];
  lines.forEach((l, i) => {
    if (i !== lineIdx && l.notes.length === src.notes.length && lineKey(l) === key) out.push(i);
  });
  return out;
}

/**
 * Copy the relative timing, pitches and kinds of line `srcIdx` onto `targets` (default: all repeats).
 * Each target keeps its own first-note start as anchor.
 */
export function applyToRepeats(st: EditState, srcIdx: number, targets?: number[]): EditState {
  const tg = targets ?? findRepeats(st.song, st.track, srcIdx);
  if (!tg.length) return st;
  return edit(st, st.sel, (_sel, lines) => {
    const src = lines[srcIdx];
    if (!src) return;
    const s0 = src.notes[0].start;
    for (const ti of tg) {
      const t = lines[ti];
      if (!t || t.notes.length !== src.notes.length) continue;
      const anchor = t.notes[0].start;
      t.notes.forEach((n, i) => {
        const s = src.notes[i];
        n.start = anchor + (s.start - s0);
        n.duration = s.duration;
        n.pitch = s.pitch;
        n.kind = s.kind;
        touch(n);
      });
    }
  });
}

/* ------------------------------------------------------------------ tap-along */

export interface Tap {
  /** key down, song seconds */
  down: number;
  /** key up, song seconds */
  up: number;
}

/** Apply taps in order to the notes starting at `from` (crossing line boundaries). Selects the last tapped note. */
export function applyTaps(st: EditState, from: NoteRef, taps: Tap[]): EditState {
  const order: NoteRef[] = [];
  let r: NoteRef | null = getNote(st.song, st.track, from) ? from : null;
  while (r && order.length < taps.length) {
    order.push(r);
    r = nextRef(st.song, st.track, r, 1);
  }
  if (!order.length) return st;
  return edit(st, order, (notes) => {
    notes.forEach((n, i) => {
      const tp = taps[i];
      n.start = Math.max(0, tp.down);
      n.duration = Math.max(MIN_DUR, tp.up - tp.down);
      touch(n);
    });
    return notes.slice(-1);
  });
}

/* ------------------------------------------------------------------ diffs */

function lineSig(l: Line): string {
  return l.notes.map((n) => `${n.start.toFixed(4)}/${n.duration.toFixed(4)}/${n.text}`).join("|");
}

/** Indexes of lines in `cur` whose timing/text differ from every line in `base` (for re-pitch). */
export function changedLines(base: Song, cur: Song, track: number): number[] {
  const known = new Set(linesOf(base, track).map(lineSig));
  const out: number[] = [];
  linesOf(cur, track).forEach((l, i) => {
    if (!known.has(lineSig(l))) out.push(i);
  });
  return out;
}

/* ------------------------------------------------------------------ history */

/** Unlimited undo/redo stack of immutable snapshots. */
export class History<T> {
  past: T[] = [];
  future: T[] = [];
  constructor(public present: T) {}
  /** add a new state (clears redo) */
  push(next: T): void {
    if (next === this.present) return;
    this.past.push(this.present);
    this.present = next;
    this.future = [];
  }
  /** replace the present without a new undo step (live drag preview) */
  replace(next: T): void {
    this.present = next;
  }
  undo(): boolean {
    const p = this.past.pop();
    if (p === undefined) return false;
    this.future.push(this.present);
    this.present = p;
    return true;
  }
  redo(): boolean {
    const f = this.future.pop();
    if (f === undefined) return false;
    this.past.push(this.present);
    this.present = f;
    return true;
  }
  get canUndo(): boolean {
    return this.past.length > 0;
  }
  get canRedo(): boolean {
    return this.future.length > 0;
  }
  reset(present: T): void {
    this.past = [];
    this.future = [];
    this.present = present;
  }
}

/* ------------------------------------------------------------------ analyzer word confidence */


function overlaps(a0: number, a1: number, b0: number, b1: number): boolean {
  return Math.min(a1, b1) - Math.max(a0, b0) > 0.005;
}

/**
 * Notes parsed from song.txt carry no confidence; take it from analysis.json words
 * (lowest confidence of the words overlapping a note). Notes that already have a confidence are kept.
 */
export function withWordConfidence(song: Song, words: AlignedWord[] | undefined): Song {
  if (!words?.length) return song;
  const s = cloneSong(song);
  const sorted = [...words].sort((a, b) => a.start - b.start);
  for (const t of s.tracks)
    for (const l of t.lines)
      for (const n of l.notes) {
        if (n.confidence !== undefined) continue;
        const e = n.start + n.duration;
        let c: number | undefined;
        for (const w of sorted) {
          if (w.start > e) break;
          if (overlaps(n.start, e, w.start, w.end)) c = c === undefined ? w.confidence : Math.min(c, w.confidence);
        }
        if (c !== undefined) n.confidence = c;
      }
  return s;
}

/** After saving: words overlapping trusted notes (confidence 1) become trusted in analysis.json too. */
export function trustWords(analysis: Analysis, song: Song): Analysis {
  const trusted = song.tracks.flatMap((t) => t.lines.flatMap((l) => l.notes)).filter((n) => n.confidence === 1);
  const words = analysis.words.map((w) =>
    w.confidence < 1 && trusted.some((n) => overlaps(n.start, n.start + n.duration, w.start, w.end))
      ? { ...w, confidence: 1 }
      : w,
  );
  return { ...analysis, words };
}

/* ------------------------------------------------------------------ save resolution */

/**
 * UltraStar stores beats, so edits finer than one beat would be rounded away on save.
 * If any note does not sit on the beat grid (within 1 µs), multiply BPM by an integer k
 * (old beats map exactly to k*beat, so untouched notes stay put) and re-derive beats.
 * k is the smallest value that makes one beat <= maxBeatSec AND puts every note exactly on the grid
 * (e.g. 10 ms nudges on a 480 BPM chart need k = 16); when no k up to a beat of finestBeatSec does,
 * the finest grid is used, so a saved time is never more than finestBeatSec / 2 from what was edited.
 * Use `snapToSaved` afterwards to show exactly the times that the file will hold.
 */
export function ensureBeatResolution(song: Song, maxBeatSec = 0.01, finestBeatSec = 0.001): Song {
  const h = song.header;
  const bs = 60 / (h.bpm * 4);
  const gapS = h.gap / 1000;
  const all = song.tracks.flatMap((t) => t.lines.flatMap((l) => l.notes));
  const fits = (k: number) => {
    const nbs = bs / k;
    const on = (t: number) => {
      const b = (t - gapS) / nbs;
      return Math.abs(b - Math.round(b)) * nbs < 1e-6;
    };
    return all.every((n) => on(n.start) && on(n.start + n.duration));
  };
  if (fits(1)) return song;
  const kMin = Math.max(1, Math.ceil(bs / maxBeatSec - 1e-9));
  const kMax = Math.max(kMin, Math.ceil(bs / finestBeatSec - 1e-9));
  let k = kMax;
  for (let c = kMin; c <= kMax; c++)
    if (fits(c)) {
      k = c;
      break;
    }
  const s = cloneSong(song);
  s.header.bpm = h.bpm * k;
  const nbs = bs / k;
  for (const t of s.tracks)
    for (const l of t.lines)
      for (const n of l.notes) {
        const b0 = Math.round((n.start - gapS) / nbs);
        const b1 = Math.round((n.start + n.duration - gapS) / nbs);
        n.beat = b0;
        n.beats = Math.max(n.kind === "freestyle" ? 0 : 1, b1 - b0);
      }
  return s;
}

/**
 * The song exactly as it will read back from disk: note times re-derived from the written beats
 * (write -> parse round trip), everything else (selection-relevant structure, confidences) kept.
 * Returns the input unchanged when nothing moved, or when the round trip changes the structure.
 */
export function snapToSaved(song: Song): Song {
  let back: Song;
  try {
    back = parseUltraStar(writeUltraStar(song));
  } catch {
    return song;
  }
  const s = cloneSong(song);
  let moved = false;
  for (let ti = 0; ti < s.tracks.length; ti++) {
    const mine = s.tracks[ti].lines.filter((l) => l.notes.length);
    const theirs = back.tracks[ti]?.lines ?? [];
    if (mine.length !== theirs.length) return song;
    for (let li = 0; li < mine.length; li++) {
      const a = mine[li].notes;
      const b = theirs[li].notes;
      if (a.length !== b.length) return song;
      for (let ni = 0; ni < a.length; ni++) {
        const n = a[ni];
        const m = b[ni];
        if (Math.abs(n.start - m.start) > 1e-9 || Math.abs(n.duration - m.duration) > 1e-9) moved = true;
        n.start = m.start;
        n.duration = m.duration;
        n.beat = m.beat;
        n.beats = m.beats;
      }
      refreshLine(mine[li]);
    }
  }
  if (!moved) return song;
  s.header.bpm = back.header.bpm;
  s.header.gap = back.header.gap;
  return s;
}
