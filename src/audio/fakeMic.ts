/**
 * Fake mic: a simulated singer that follows a chart (or a scripted pitch function) with
 * pitch noise, vibrato, late onsets and occasional missed notes. Deterministic (seeded).
 * Used by tests in other streams and by "demo mode".
 */
import type { Song, Note } from "../chart/types";
import type { MicInput, PitchFrame } from "./types";
import { hzToMidi, midiToHz } from "./pitch";

export interface FakeSingerOptions {
  /** chart to follow */
  song?: Song;
  trackIndex?: number;
  /** alternative to song: pitch in Hz at song time t (0 = silent) */
  script?: (t: number) => number;
  /** random pitch error, std dev in cents (default 25) */
  noiseCents?: number;
  /** constant offset in semitones, e.g. -12 = singing an octave down (default 0) */
  transpose?: number;
  /** vibrato depth in cents (default 30) at 5.5 Hz */
  vibratoCents?: number;
  /** fraction of notes the singer skips entirely (default 0.05) */
  missRate?: number;
  /** singer starts each note this late, seconds (default 0.05) */
  onsetLagSec?: number;
  /** singer releases each note this early, seconds (default 0.03) */
  releaseEarlySec?: number;
  /** "skill" shortcut 0..1: overrides noise/missRate if given (1 = near perfect) */
  skill?: number;
  seed?: number;
  /** frame spacing in seconds (default 512/48000) */
  hopSec?: number;
  /** dBFS reported for voiced frames (default -20) */
  db?: number;
}

export interface FakeMicOptions extends FakeSingerOptions {
  songClock: () => number;
  deviceId?: string;
  channel?: number;
  latencyMs?: number;
  /** emit frames automatically on a timer (default true in browsers). Otherwise call pump(). */
  autoStart?: boolean;
}

export interface FakeMicInput extends MicInput {
  /** emit all frames up to song time `t` (default songClock()) */
  pump(t?: number): void;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(n: number, seed: number): number {
  let h = (Math.floor(n * 1000) ^ (seed * 2654435761)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Build a stateless pitch function (song time -> target Hz or 0) for a simulated singer. */
export function fakeSinger(opts: FakeSingerOptions): (t: number) => number {
  const seed = opts.seed ?? 1;
  const skill = opts.skill;
  const missRate = opts.missRate ?? (skill !== undefined ? (1 - skill) * 0.2 : 0.05);
  const transpose = opts.transpose ?? 0;
  const lag = opts.onsetLagSec ?? 0.05;
  const rel = opts.releaseEarlySec ?? 0.03;
  if (opts.script) return opts.script;
  const notes: Note[] = [];
  const track = opts.song?.tracks[opts.trackIndex ?? 0];
  if (track) for (const l of track.lines) for (const n of l.notes) if (n.kind !== "freestyle") notes.push(n);
  notes.sort((a, b) => a.start - b.start);
  const starts = notes.map((n) => n.start);
  return (t: number) => {
    // binary search last note starting <= t - lag
    let lo = 0;
    let hi = starts.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= t - lag) {
        idx = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (idx < 0) return 0;
    const n = notes[idx];
    if (t > n.start + Math.max(n.duration - rel, 0.04)) return 0;
    if (hash(idx, seed) < missRate) return 0;
    return midiToHz(n.pitch + transpose);
  };
}

/** Pure generator: frames between song times [from, to). Deterministic for a given seed. */
export function fakeFrames(opts: FakeSingerOptions, from: number, to: number): PitchFrame[] {
  const out: PitchFrame[] = [];
  const gen = frameGenerator(opts);
  const hop = opts.hopSec ?? 512 / 48000;
  for (let t = Math.ceil(from / hop) * hop; t < to; t += hop) out.push(gen(t));
  return out;
}

function frameGenerator(opts: FakeSingerOptions): (t: number) => PitchFrame {
  const target = fakeSinger(opts);
  const rnd = mulberry32(opts.seed ?? 1);
  const noiseCents = opts.noiseCents ?? (opts.skill !== undefined ? 10 + (1 - opts.skill) * 80 : 25);
  const vib = opts.vibratoCents ?? 30;
  const db = opts.db ?? -20;
  let drift = 0; // slow random walk in cents, plus per-frame jitter
  return (t: number) => {
    const hz0 = target(t);
    if (hz0 <= 0) {
      drift *= 0.5;
      return { t, hz: 0, midi: NaN, clarity: 0.3 + rnd() * 0.4, db: -60 + rnd() * 6 };
    }
    // gaussian-ish noise (sum of uniforms)
    const g = (rnd() + rnd() + rnd() - 1.5) * 2;
    drift = drift * 0.97 + g * noiseCents * 0.25;
    const cents = drift + g * noiseCents * 0.3 + vib * Math.sin(2 * Math.PI * 5.5 * t);
    const midi = hzToMidi(hz0) + cents / 100;
    return { t, hz: midiToHz(midi), midi, clarity: 0.92 + rnd() * 0.08, db: db + (rnd() - 0.5) * 4 };
  };
}

/** A MicInput that emits simulated frames following songClock(). */
export function createFakeMic(opts: FakeMicOptions): FakeMicInput {
  const listeners = new Set<(f: PitchFrame) => void>();
  const gen = frameGenerator(opts);
  const hop = opts.hopSec ?? 512 / 48000;
  let cursor = NaN;
  let timer: ReturnType<typeof setInterval> | undefined;
  const mic: FakeMicInput = {
    deviceId: opts.deviceId ?? "fake",
    channel: opts.channel ?? 0,
    latencyMs: opts.latencyMs ?? 0,
    onFrame(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    pump(t = opts.songClock()) {
      if (!Number.isFinite(t)) return;
      if (Number.isNaN(cursor) || t < cursor - 0.25 || t - cursor > 2) cursor = Math.ceil(t / hop) * hop; // start / seek
      let n = 0;
      while (cursor <= t && n++ < 400) {
        const f = gen(cursor);
        cursor += hop;
        for (const cb of listeners) cb(f);
      }
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      listeners.clear();
    },
  };
  if (opts.autoStart ?? typeof window !== "undefined") timer = setInterval(() => mic.pump(), 15);
  return mic;
}
