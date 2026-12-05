/**
 * CONTRACT 4: scoring. Owned by W4 (score). Pure TS, no DOM.
 */
import type { Song, Note } from "../chart/types";
import type { PitchFrame } from "../audio/types";

export type Difficulty = "easy" | "normal" | "hard";

/** Performous-style smooth credit thresholds in semitones */
export const DIFFICULTY_TOLERANCE: Record<Difficulty, { full: number; zero: number }> = {
  easy: { full: 1.5, zero: 2.5 },
  normal: { full: 0.5, zero: 1.5 },
  hard: { full: 0.5, zero: 1.0 },
};

export type LineRating = "perfect" | "great" | "good" | "ok" | "miss";

export interface NoteResult {
  note: Note;
  /** 0..1 fraction of the note credited */
  hit: number;
}

export interface LineResult {
  lineIndex: number;
  score: number; // points earned on this line incl. line bonus
  perfection: number; // 0..1
  rating: LineRating;
}

export interface ScoreState {
  total: number; // 0..10000 (rounded for display)
  notes: number; // note points so far (<= 9000)
  lineBonus: number; // <= 1000
  combo: number; // consecutive lines rated good or better
  maxCombo: number;
  lines: LineResult[];
  /** live: is the singer currently on pitch for the active note (for glow) */
  onPitch: boolean;
  /** live: credit (0..1) of the latest frame, for pitch trail coloring */
  lastCredit: number;
}

export interface RatingTitle {
  min: number;
  title: string;
}

/** Live scorer: feed frames as they arrive, read state each render frame. */
export interface Scorer {
  push(frame: PitchFrame): void;
  /** call with current song time so lines get finalized even during silence */
  tick(songTime: number): LineResult | null;
  readonly state: ScoreState;
  /** final result after song end */
  finish(): ScoreState;
  /** 0..1 fraction of this note credited so far (for filling note bars); 0 for unknown/freestyle notes */
  noteHit(note: Note): number;
}

export type CreateScorer = (song: Song, trackIndex: number, difficulty: Difficulty) => Scorer;
