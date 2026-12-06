/**
 * Auto-delay from singing (pure, unit-tested).
 *
 * The saved mic latency (beep calibration or default) is often off for a real singer: Bluetooth or
 * TV audio paths, USB interfaces with big buffers, or no calibration at all. During the first ~30 s
 * of a song we cross-correlate what the singer did (voiced frames and their pitch) with the chart:
 * for each candidate total delay D (-100..+500 ms) we shift every frame back by D and score how well
 * it lands — inside a note at the right pitch class (+1), inside a note off pitch (+0.15), in a gap
 * between notes (-0.5), silent inside a note (-0.15). The best D wins if the score curve has a clear,
 * unique peak and enough of the singing actually matched; silence or random singing produce a flat
 * curve and are rejected, so the delay never drifts on bad input.
 */
import type { PitchFrame } from "./types";

export interface DelayFrame {
  /** capture time on the song timeline WITHOUT latency compensation (frame.t + appliedLatency), s */
  raw: number;
  /** detected pitch (MIDI) or NaN when unvoiced */
  midi: number;
}

export interface DelayNote {
  start: number;
  duration: number;
  pitch: number;
  kind?: string;
}

export interface DelayEstimateOptions {
  minLagMs?: number;
  maxLagMs?: number;
  stepMs?: number;
  /** voiced frames needed before trusting anything (~86 frames/s) */
  minVoiced?: number;
  /** fraction of voiced frames that must land on the right pitch at the best lag */
  minMatch?: number;
  /** confidence needed for `ok` */
  minConfidence?: number;
}

export interface DelayEstimate {
  /** estimated total mic delay, ms (meaningful when ok) */
  delayMs: number;
  /** 0..1 */
  confidence: number;
  voiced: number;
  /** fraction of voiced frames on pitch at the best lag */
  match: number;
  ok: boolean;
  /** why it was rejected */
  reason?: "silence" | "no-match" | "ambiguous";
  /** score per lag (normalised by voiced frames), for diagnostics */
  curve?: { lagMs: number; score: number }[];
}

const W_HIT = 1;
const W_NEAR = 0.15;
const W_GAP = -0.5;
const W_SILENT = -0.15;

function scorable(notes: DelayNote[]): DelayNote[] {
  return notes.filter((n) => n.kind !== "freestyle" && n.duration > 0).sort((a, b) => a.start - b.start);
}

/** index of the note covering t, or -1 */
function noteIdx(ns: DelayNote[], starts: Float64Array, t: number): number {
  let lo = 0;
  let hi = ns.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (starts[m] <= t) (ans = m), (lo = m + 1);
    else hi = m - 1;
  }
  if (ans < 0) return -1;
  return t <= starts[ans] + ns[ans].duration ? ans : -1;
}

/** pitch-class distance in semitones, 0..6 */
function pcDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 12;
  return d > 6 ? 12 - d : d;
}

export function estimateMicDelay(frames: DelayFrame[], notesIn: DelayNote[], o: DelayEstimateOptions = {}): DelayEstimate {
  const minLag = o.minLagMs ?? -100;
  const maxLag = o.maxLagMs ?? 500;
  const step = o.stepMs ?? 5;
  const minVoiced = o.minVoiced ?? 250;
  const minMatch = o.minMatch ?? 0.3;
  const minConf = o.minConfidence ?? 0.5;
  const notes = scorable(notesIn);
  const starts = Float64Array.from(notes.map((n) => n.start));
  const voicedIdx: number[] = [];
  for (let i = 0; i < frames.length; i++) if (Number.isFinite(frames[i].midi)) voicedIdx.push(i);
  const V = voicedIdx.length;
  if (V < minVoiced || !notes.length) return { delayMs: NaN, confidence: 0, voiced: V, match: 0, ok: false, reason: "silence" };
  // only the time span the singer was being listened to counts (frames outside the chart span are ignored)
  const lags: number[] = [];
  for (let l = minLag; l <= maxLag + 1e-9; l += step) lags.push(l);
  const scores = new Float64Array(lags.length);
  const hits = new Float64Array(lags.length);
  for (let k = 0; k < lags.length; k++) {
    const D = lags[k] / 1000;
    let s = 0;
    let h = 0;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const ts = f.raw - D;
      const ni = noteIdx(notes, starts, ts);
      if (Number.isFinite(f.midi)) {
        if (ni < 0) s += W_GAP;
        else {
          const n = notes[ni];
          if (n.kind === "rap" || n.kind === "rapGolden" || pcDist(f.midi, n.pitch) <= 1) {
            s += W_HIT;
            h++;
          } else s += W_NEAR;
        }
      } else if (ni >= 0) s += W_SILENT;
    }
    scores[k] = s / V;
    hits[k] = h / V;
  }
  // light smoothing (3 taps) against frame-grid aliasing
  const sm = new Float64Array(lags.length);
  for (let k = 0; k < lags.length; k++) {
    const a = scores[Math.max(0, k - 1)];
    const b = scores[k];
    const c = scores[Math.min(lags.length - 1, k + 1)];
    sm[k] = (a + 2 * b + c) / 4;
  }
  let best = 0;
  for (let k = 1; k < sm.length; k++) if (sm[k] > sm[best]) best = k;
  const sorted = Array.from(sm).sort((a, b) => a - b);
  const med = sorted[sorted.length >> 1];
  const peak = sm[best];
  // best competing peak at least 80 ms away
  let second = -Infinity;
  for (let k = 0; k < sm.length; k++) if (Math.abs(lags[k] - lags[best]) >= 80 && sm[k] > second) second = sm[k];
  const contrast = peak - med;
  // the curve is flat-topped (every frame already sits inside its note over a range of lags):
  // take the middle of the plateau around the best lag
  const tol = Math.max(0.003, 0.04 * contrast);
  let lo = best;
  let hi = best;
  while (lo > 0 && sm[lo - 1] >= peak - tol) lo--;
  while (hi < sm.length - 1 && sm[hi + 1] >= peak - tol) hi++;
  const delay = (lags[lo] + lags[hi]) / 2;
  const unique = Number.isFinite(second) ? (peak - second) / Math.max(1e-9, contrast) : 1;
  const match = hits[best];
  // contrast: how much better the best lag is than a typical one (0.25 per voiced frame is a clear peak)
  const confidence = Math.max(0, Math.min(1, contrast / 0.25)) * Math.max(0, Math.min(1, unique / 0.3)) * Math.max(0, Math.min(1, match / (minMatch + 0.15)));
  const curve = lags.map((lagMs, k) => ({ lagMs, score: sm[k] }));
  if (match < minMatch) return { delayMs: delay, confidence, voiced: V, match, ok: false, reason: "no-match", curve };
  if (confidence < minConf) return { delayMs: delay, confidence, voiced: V, match, ok: false, reason: "ambiguous", curve };
  return { delayMs: delay, confidence, voiced: V, match, ok: true, curve };
}

export interface AutoDelayOptions extends DelayEstimateOptions {
  /** listen this long after the first note before deciding, s (default 30) */
  windowSec?: number;
  /** keep trying (every `retrySec`) until this long after the first note, then give up (default 75) */
  maxWindowSec?: number;
  retrySec?: number;
  /** only adjust when the estimate differs from the current latency by more than this, ms (default 40) */
  thresholdMs?: number;
}

export type AutoDelayDecision =
  | { action: "apply"; delayMs: number; estimate: DelayEstimate }
  | { action: "keep"; estimate: DelayEstimate }
  | { action: "giveup"; estimate: DelayEstimate };

/**
 * Collects one singer's frames during the first part of a song and decides once whether the mic
 * delay should change. Feed every live frame with the latency it was compensated with; poll with the
 * song time (a few times per second is plenty).
 */
export class AutoDelayTracker {
  private frames: DelayFrame[] = [];
  private notes: DelayNote[];
  private startT: number;
  private nextCheck: number;
  readonly windowSec: number;
  readonly maxWindowSec: number;
  readonly retrySec: number;
  readonly thresholdMs: number;
  done = false;
  last: DelayEstimate | null = null;

  constructor(notes: DelayNote[], private o: AutoDelayOptions = {}) {
    this.notes = scorable(notes);
    this.windowSec = o.windowSec ?? 30;
    this.maxWindowSec = Math.max(this.windowSec, o.maxWindowSec ?? 75);
    this.retrySec = o.retrySec ?? 10;
    this.thresholdMs = o.thresholdMs ?? 40;
    this.startT = (this.notes[0]?.start ?? 0) - 0.5;
    this.nextCheck = this.startT + this.windowSec;
    if (!this.notes.length) this.done = true;
  }

  /** forget collected frames (restart / seek back) without changing the decision state */
  reset() {
    this.frames = [];
    this.nextCheck = this.startT + this.windowSec;
  }

  push(f: Pick<PitchFrame, "t" | "midi">, latencyMs: number) {
    if (this.done) return;
    const raw = f.t + latencyMs / 1000;
    if (raw < this.startT - 1 || raw > this.startT + this.maxWindowSec + 1) return;
    if (this.frames.length < 20_000) this.frames.push({ raw, midi: Number.isFinite(f.midi) ? f.midi : NaN });
  }

  /** returns a decision once (then `done`), or null while still listening */
  poll(songTime: number, currentLatencyMs: number): AutoDelayDecision | null {
    if (this.done || songTime < this.nextCheck) return null;
    const est = estimateMicDelay(this.frames, this.notes, this.o);
    this.last = est;
    if (est.ok) {
      this.done = true;
      const ms = Math.round(est.delayMs / 10) * 10;
      if (Math.abs(ms - currentLatencyMs) > this.thresholdMs) return { action: "apply", delayMs: Math.max(0, ms), estimate: est };
      return { action: "keep", estimate: est };
    }
    this.nextCheck = songTime + this.retrySec;
    if (songTime >= this.startT + this.maxWindowSec) {
      this.done = true;
      return { action: "giveup", estimate: est };
    }
    return null;
  }
}

/** value of a linear ramp from `from` to `to` over `durSec`, at `elapsedSec` */
export function rampValue(from: number, to: number, elapsedSec: number, durSec: number): number {
  if (durSec <= 0 || elapsedSec >= durSec) return to;
  if (elapsedSec <= 0) return from;
  return from + (to - from) * (elapsedSec / durSec);
}
