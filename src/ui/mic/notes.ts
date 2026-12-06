/** Note naming helpers for the mic check / tuner. */
const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

export interface NoteInfo {
  /** nearest MIDI note */
  midi: number;
  /** letter incl. accidental, e.g. "A" or "C#" */
  letter: string;
  octave: number;
  /** "A4" */
  name: string;
  /** deviation from the nearest note, -50..+50 cents */
  cents: number;
}

export function noteInfo(midi: number): NoteInfo | null {
  if (!Number.isFinite(midi)) return null;
  const n = Math.round(midi);
  const letter = NAMES[((n % 12) + 12) % 12];
  const octave = Math.floor(n / 12) - 1;
  return { midi: n, letter, octave, name: `${letter}${octave}`, cents: Math.round((midi - n) * 100) };
}

export function noteName(midi: number): string {
  return noteInfo(midi)?.name ?? "";
}

/** median of the finite values (used to steady the displayed note) */
export function median(xs: number[]): number {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** dBFS -> 0..1 meter position (-60 dB = empty, 0 dB = full) */
export function dbToLevel(db: number, floor = -60): number {
  if (!Number.isFinite(db)) return 0;
  return Math.max(0, Math.min(1, (db - floor) / -floor));
}

export interface ClapDetectInput {
  /** frames: ctx time of the frame centre + level */
  frames: { c: number; db: number }[];
  /** ctx times of the clicks the singer clapped along with */
  clicks: number[];
  /** ctx time before which the room is considered quiet (noise floor) */
  quietUntil: number;
  /** half analysis window, s: an onset is heard about this long after the window centre */
  halfWinSec?: number;
}

/**
 * Clap test: find the first loud rising edge after each click, return the median delay in ms
 * (or null with fewer than 4 hits). Works with either the claps or the clicks bleeding in.
 */
export function detectClapDelay({ frames, clicks, quietUntil, halfWinSec = 0.016 }: ClapDetectInput): number | null {
  const quiet = frames.filter((f) => f.c < quietUntil).map((f) => (Number.isFinite(f.db) ? f.db : -100));
  const floor = quiet.length ? median(quiet) : -70;
  const thr = Math.max(floor + 15, -50);
  const delays: number[] = [];
  for (const t of clicks) {
    for (let i = 1; i < frames.length; i++) {
      const f = frames[i];
      if (f.c < t - 0.15) continue;
      if (f.c > t + 0.7) break;
      const prev = frames[i - 1].db;
      if (f.db >= thr && !(prev >= thr)) {
        delays.push((f.c + halfWinSec - t) * 1000);
        break;
      }
    }
  }
  if (delays.length < 4) return null;
  return Math.max(0, Math.round(median(delays)));
}
