/**
 * W4 scoring: UltraStar-style 10,000-point totals with Performous-style smooth pitch credit.
 *
 * - 9,000 points for notes, 1,000 line bonus.
 * - Note points are per unit time, weighted by duration; golden/rapGolden x2, freestyle not scored.
 *   pointsPerWeightUnit = 9000 / sum(duration * weight) over the track's scorable notes.
 * - Pitch is octave-agnostic: error = (sung - target) mod 12, wrapped into [-6, 6].
 * - Per frame credit: 1 if |err| <= full, 0 if |err| >= zero, linear in between (DIFFICULTY_TOLERANCE).
 *   Rap notes are timing only: any voiced frame (or a frame louder than RAP_MIN_DB) gets credit 1.
 * - Each frame credits min(time since previous frame, 50 ms) * credit seconds to the note active at
 *   frame.t, capped at the note's duration.
 * - LINE BONUS: 1000 split equally across lines that have scorable notes. Each line earns
 *     bonus = (1000 / scorableLines) * clamp(perfection / LINE_BONUS_FULL_AT, 0, 1)
 *   where perfection = lineNotePoints / lineMaxPoints and LINE_BONUS_FULL_AT = 0.9,
 *   i.e. UltraStar-like forgiveness: hitting ~90% of a line already earns its full bonus,
 *   and the bonus falls off linearly below that.
 * - Line rating (on raw perfection): perfect >= .95, great >= .8, good >= .6, ok >= .3, else miss.
 *   Combo counts consecutive lines rated good or better.
 */
import type { Song, Note } from "../chart/types";
import type { PitchFrame } from "../audio/types";
import {
  DIFFICULTY_TOLERANCE,
  type CreateScorer,
  type Difficulty,
  type LineRating,
  type LineResult,
  type RatingTitle,
  type ScoreState,
  type Scorer,
} from "./types";

export * from "./types";

export const MAX_NOTE_POINTS = 9000;
export const MAX_LINE_BONUS = 1000;
export const MAX_SCORE = MAX_NOTE_POINTS + MAX_LINE_BONUS;
/** perfection at which a line earns its full line bonus */
export const LINE_BONUS_FULL_AT = 0.9;
/** a line is finalized this long after its end */
export const LINE_FINALIZE_DELAY = 0.25;
/** max seconds a single frame may credit */
export const MAX_FRAME_DT = 0.05;
/** rap notes: an unvoiced frame louder than this still counts (dBFS) */
export const RAP_MIN_DB = -40;
const DEFAULT_HOP = 512 / 44100;

export const RATING_TITLES: RatingTitle[] = [
  { min: 0, title: "Tone Deaf" },
  { min: 2010, title: "Amateur" },
  { min: 4010, title: "Wannabe" },
  { min: 5010, title: "Hopeful" },
  { min: 6010, title: "Rising Star" },
  { min: 7510, title: "Lead Singer" },
  { min: 8510, title: "Superstar" },
  { min: 9010, title: "Karaoke Legend" },
];

export function ratingTitle(total: number): string {
  let title = RATING_TITLES[0].title;
  for (const r of RATING_TITLES) if (total >= r.min) title = r.title;
  return title;
}

const LINE_LABELS: Record<LineRating, string> = {
  perfect: "Perfect!",
  great: "Great!",
  good: "Good",
  ok: "OK",
  miss: "Miss",
};

export function lineRatingLabel(r: LineRating): string {
  return LINE_LABELS[r];
}

export function rateLine(perfection: number): LineRating {
  if (perfection >= 0.95) return "perfect";
  if (perfection >= 0.8) return "great";
  if (perfection >= 0.6) return "good";
  if (perfection >= 0.3) return "ok";
  return "miss";
}

export function isGoodOrBetter(r: LineRating): boolean {
  return r === "perfect" || r === "great" || r === "good";
}

/** weight of a note kind: golden x2, freestyle 0 */
export function noteWeight(note: Note): number {
  switch (note.kind) {
    case "golden":
    case "rapGolden":
      return 2;
    case "freestyle":
      return 0;
    default:
      return 1;
  }
}

export function isRap(note: Note): boolean {
  return note.kind === "rap" || note.kind === "rapGolden";
}

/** octave-agnostic pitch error in semitones, wrapped into [-6, 6] */
export function pitchError(sungMidi: number, targetMidi: number): number {
  let e = (((sungMidi - targetMidi) % 12) + 12) % 12;
  if (e > 6) e -= 12;
  return e;
}

/** Performous smooth credit 0..1 for a pitch error */
export function pitchCredit(errSemitones: number, difficulty: Difficulty): number {
  const { full, zero } = DIFFICULTY_TOLERANCE[difficulty];
  const a = Math.abs(errSemitones);
  if (a <= full) return 1;
  if (a >= zero) return 0;
  return (zero - a) / (zero - full);
}

function isVoiced(f: PitchFrame): boolean {
  return f.hz > 0 && Number.isFinite(f.midi);
}

/** credit 0..1 of one frame against one note */
export function frameCredit(frame: PitchFrame, note: Note, difficulty: Difficulty): number {
  if (note.kind === "freestyle") return 0;
  if (isRap(note)) return isVoiced(frame) || frame.db >= RAP_MIN_DB ? 1 : 0;
  if (!isVoiced(frame)) return 0;
  return pitchCredit(pitchError(frame.midi, note.pitch), difficulty);
}

interface NoteSlot {
  note: Note;
  lineIndex: number;
  start: number;
  end: number;
  weight: number;
  credited: number; // seconds credited (<= duration)
}

interface LineSlot {
  lineIndex: number;
  end: number;
  maxPoints: number;
  notes: NoteSlot[];
  finalized: boolean;
}

/** Alias kept for readability; Scorer already includes noteHit(). */
export type KaraokeScorer = Scorer;

export const createScorer: CreateScorer = (song: Song, trackIndex: number, difficulty: Difficulty) =>
  createKaraokeScorer(song, trackIndex, difficulty);

export function createKaraokeScorer(song: Song, trackIndex: number, difficulty: Difficulty): KaraokeScorer {
  const track = song.tracks[trackIndex] ?? song.tracks[0];
  const allSlots: NoteSlot[] = [];
  const lines: LineSlot[] = [];
  let totalWeight = 0;

  (track?.lines ?? []).forEach((line, lineIndex) => {
    const ls: LineSlot = { lineIndex, end: line.end, maxPoints: 0, notes: [], finalized: false };
    let lineEnd = line.end;
    for (const note of line.notes) {
      const slot: NoteSlot = {
        note,
        lineIndex,
        start: note.start,
        end: note.start + Math.max(0, note.duration),
        weight: noteWeight(note),
        credited: 0,
      };
      allSlots.push(slot);
      ls.notes.push(slot);
      lineEnd = Math.max(lineEnd, slot.end);
      totalWeight += slot.weight * Math.max(0, note.duration);
    }
    ls.end = Number.isFinite(lineEnd) ? lineEnd : line.end;
    lines.push(ls);
  });

  const ppu = totalWeight > 0 ? MAX_NOTE_POINTS / totalWeight : 0;
  for (const ls of lines) {
    ls.maxPoints = ls.notes.reduce((s, n) => s + n.weight * (n.end - n.start) * ppu, 0);
  }
  const scorableLines = lines.filter((l) => l.maxPoints > 0);
  const bonusPerLine = scorableLines.length > 0 ? MAX_LINE_BONUS / scorableLines.length : 0;
  // lines in order of end time for finalization
  const finalizeOrder = [...scorableLines].sort((a, b) => a.end - b.end);
  let finalizeCursor = 0;

  // notes sorted by start for cursor search (only notes that can take credit)
  const slots = allSlots.filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
  const byNote = new Map<Note, NoteSlot>();
  for (const s of allSlots) byNote.set(s.note, s);
  let cursor = 0;

  let notePoints = 0;
  let lineBonus = 0;
  let combo = 0;
  let maxCombo = 0;
  const results: LineResult[] = [];
  let onPitch = false;
  let lastCredit = 0;
  let lastT = -Infinity;
  let hop = DEFAULT_HOP;

  function findSlot(t: number): NoteSlot | null {
    if (slots.length === 0) return null;
    // move back on slight disorder
    while (cursor > 0 && t < slots[cursor].start) cursor--;
    // move forward past notes that ended
    while (cursor < slots.length - 1 && t >= slots[cursor].end && t >= slots[cursor + 1].start) cursor++;
    // overlapping notes are rare; check cursor and the next one
    for (let i = cursor; i < Math.min(slots.length, cursor + 2); i++) {
      const s = slots[i];
      if (t >= s.start && t < s.end) return s;
    }
    return null;
  }

  function linePoints(ls: LineSlot): number {
    return ls.notes.reduce((s, n) => s + n.weight * n.credited * ppu, 0);
  }

  function finalizeLine(ls: LineSlot): LineResult {
    ls.finalized = true;
    const pts = linePoints(ls);
    const perfection = Math.min(1, ls.maxPoints > 0 ? pts / ls.maxPoints : 0);
    const bonus = bonusPerLine * Math.min(1, Math.max(0, perfection / LINE_BONUS_FULL_AT));
    lineBonus += bonus;
    const rating = rateLine(perfection);
    if (isGoodOrBetter(rating)) {
      combo++;
      maxCombo = Math.max(maxCombo, combo);
    } else {
      combo = 0;
    }
    const r: LineResult = { lineIndex: ls.lineIndex, score: Math.round(pts + bonus), perfection, rating };
    results.push(r);
    return r;
  }

  function snapshot(): ScoreState {
    return {
      total: Math.round(notePoints + lineBonus),
      notes: Math.round(notePoints),
      lineBonus: Math.round(lineBonus),
      combo,
      maxCombo,
      lines: results.slice(),
      onPitch,
      lastCredit,
    };
  }

  let state = snapshot();

  const scorer: KaraokeScorer = {
    push(frame: PitchFrame) {
      const t = frame.t;
      if (!Number.isFinite(t)) return;
      let dt: number;
      if (lastT === -Infinity) dt = hop;
      else if (t > lastT) {
        const d = t - lastT;
        if (d < MAX_FRAME_DT) hop = hop * 0.9 + d * 0.1;
        dt = Math.min(d, MAX_FRAME_DT);
      } else dt = 0; // out-of-order / duplicate frame: no time to credit
      lastT = Math.max(lastT, t);

      const slot = findSlot(t);
      if (!slot || slot.weight === 0) {
        onPitch = false;
        lastCredit = 0;
      } else {
        const credit = frameCredit(frame, slot.note, difficulty);
        lastCredit = credit;
        onPitch = credit >= 0.5;
        if (credit > 0 && dt > 0) {
          const dur = slot.end - slot.start;
          const add = Math.min(dt * credit, dur - slot.credited);
          if (add > 0) {
            slot.credited += add;
            notePoints += add * slot.weight * ppu;
          }
        }
      }
      state = snapshot();
    },
    tick(songTime: number): LineResult | null {
      let newest: LineResult | null = null;
      while (
        finalizeCursor < finalizeOrder.length &&
        finalizeOrder[finalizeCursor].end + LINE_FINALIZE_DELAY <= songTime
      ) {
        const ls = finalizeOrder[finalizeCursor++];
        if (!ls.finalized) newest = finalizeLine(ls);
      }
      if (newest) state = snapshot();
      return newest;
    },
    get state() {
      return state;
    },
    finish(): ScoreState {
      while (finalizeCursor < finalizeOrder.length) {
        const ls = finalizeOrder[finalizeCursor++];
        if (!ls.finalized) finalizeLine(ls);
      }
      onPitch = false;
      const s = snapshot();
      s.total = Math.min(MAX_SCORE, Math.round((notePoints + lineBonus) / 10) * 10);
      state = s;
      return s;
    },
    noteHit(note: Note): number {
      const s = byNote.get(note);
      if (!s || s.end <= s.start) return 0;
      return Math.min(1, s.credited / (s.end - s.start));
    },
  };
  return scorer;
}

/** Per-note hit fractions (0..1) for every note of the scorer's track. */
export function noteProgress(scorer: KaraokeScorer, song: Song, trackIndex: number): Map<Note, number> {
  const m = new Map<Note, number>();
  for (const line of song.tracks[trackIndex]?.lines ?? []) for (const n of line.notes) m.set(n, scorer.noteHit(n));
  return m;
}
