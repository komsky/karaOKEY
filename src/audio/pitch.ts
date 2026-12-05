/**
 * Pure pitch helpers (no Web Audio): unit-testable in node.
 * PitchDetectorCore turns one analysis window into a gated, smoothed pitch reading.
 */
import { PitchDetector } from "pitchy";

export function hzToMidi(hz: number): number {
  return hz > 0 && Number.isFinite(hz) ? 69 + 12 * Math.log2(hz / 440) : NaN;
}

export function midiToHz(midi: number): number {
  return Number.isFinite(midi) ? 440 * Math.pow(2, (midi - 69) / 12) : 0;
}

/** RMS of a buffer in dBFS (-Infinity for silence). */
export function rmsDb(buf: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  const rms = Math.sqrt(s / Math.max(1, buf.length));
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

export interface PitchDetectorOptions {
  sampleRate?: number; // default 48000
  windowSize?: number; // default 2048
  clarityThreshold?: number; // default 0.9
  /** RMS gate in dBFS, default -45 */
  rmsGateDb?: number;
  /** median filter length in frames (odd, 1 = off), default 5 */
  medianSize?: number;
  minHz?: number; // default 60
  maxHz?: number; // default 1500
  /** frames an octave jump must persist before it is accepted, default 3 (0 = off) */
  octaveHoldFrames?: number;
}

export interface PitchReading {
  hz: number; // 0 when unvoiced
  midi: number; // NaN when unvoiced
  clarity: number;
  db: number;
  /** raw detector output before gating / smoothing */
  rawHz: number;
}

/**
 * Frame -> pitch: RMS gate, pitchy (McLeod) detection, clarity gate, octave-jump suppression,
 * median filter. Feed consecutive windows (hop 512) in order.
 */
export class PitchDetectorCore {
  readonly sampleRate: number;
  readonly windowSize: number;
  clarityThreshold: number;
  rmsGateDb: number;
  minHz: number;
  maxHz: number;
  medianSize: number;
  octaveHoldFrames: number;
  private detector: PitchDetector<Float32Array>;
  private history: number[] = []; // recent voiced/unvoiced midi (NaN = unvoiced)
  private lastOut = NaN;
  private jumpCount = 0;
  private scratch: Float32Array;

  constructor(opts: PitchDetectorOptions = {}) {
    this.sampleRate = opts.sampleRate ?? 48000;
    this.windowSize = opts.windowSize ?? 2048;
    this.clarityThreshold = opts.clarityThreshold ?? 0.9;
    this.rmsGateDb = opts.rmsGateDb ?? -45;
    this.medianSize = Math.max(1, opts.medianSize ?? 5);
    this.minHz = opts.minHz ?? 60;
    this.maxHz = opts.maxHz ?? 1500;
    this.octaveHoldFrames = opts.octaveHoldFrames ?? 3;
    this.detector = PitchDetector.forFloat32Array(this.windowSize);
    // pitchy's own volume gate is disabled; we gate on RMS ourselves
    this.detector.minVolumeDecibels = -200;
    this.scratch = new Float32Array(this.windowSize);
  }

  reset(): void {
    this.history = [];
    this.lastOut = NaN;
    this.jumpCount = 0;
  }

  process(window: ArrayLike<number>): PitchReading {
    let buf: Float32Array;
    if (window instanceof Float32Array && window.length === this.windowSize) buf = window;
    else {
      buf = this.scratch;
      const n = Math.min(window.length, this.windowSize);
      for (let i = 0; i < n; i++) buf[i] = window[i];
      buf.fill(0, n);
    }
    const db = rmsDb(buf);
    let rawHz = 0;
    let clarity = 0;
    let midi = NaN;
    if (db >= this.rmsGateDb) {
      const [p, c] = this.detector.findPitch(buf, this.sampleRate);
      rawHz = p;
      clarity = Number.isFinite(c) ? c : 0;
      if (clarity >= this.clarityThreshold && p >= this.minHz && p <= this.maxHz) midi = hzToMidi(p);
    }

    // octave-jump suppression: fold sudden +-12 / +-24 jumps back toward the current line
    if (!Number.isNaN(midi) && !Number.isNaN(this.lastOut) && this.octaveHoldFrames > 0) {
      const d = midi - this.lastOut;
      const oct = Math.round(d / 12);
      if (oct !== 0 && Math.abs(d - oct * 12) < 1.5) {
        this.jumpCount++;
        if (this.jumpCount < this.octaveHoldFrames) midi -= oct * 12;
        else {
          this.jumpCount = 0;
          this.history = this.history.map((m) => (Number.isNaN(m) ? m : m + oct * 12));
        }
      } else this.jumpCount = 0;
    }

    this.history.push(midi);
    if (this.history.length > this.medianSize) this.history.shift();

    let out = NaN;
    if (!Number.isNaN(midi)) {
      const voiced = this.history.filter((m) => !Number.isNaN(m)).sort((a, b) => a - b);
      out = voiced.length ? voiced[(voiced.length - 1) >> 1] : midi;
      if (voiced.length % 2 === 0 && voiced.length > 0) out = (voiced[voiced.length / 2 - 1] + voiced[voiced.length / 2]) / 2;
      this.lastOut = out;
    } else if (this.history.every((m) => Number.isNaN(m))) {
      this.lastOut = NaN; // sustained silence: forget the octave reference
      this.jumpCount = 0;
    }
    return { hz: midiToHz(out), midi: out, clarity, db, rawHz };
  }
}
