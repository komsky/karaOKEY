/**
 * Input level handling for the pitch detector (pure, unit-tested):
 *
 * - `AutoGain`: a slow digital gain stage applied to the detector's samples only (never the
 *   recording or the monitor). It tracks the noise floor and the singing level per analysis hop and
 *   lifts quiet mics toward `targetDb`, capped at +24 dB and so that the noise floor stays below the
 *   detector's RMS gate (amplified hiss must not open the gate).
 * - `LevelMeter`: peak/RMS ballistics + clipping detection for the tiny HUD meter.
 */
export type { MicLevels } from "./types";

export interface AutoGainOptions {
  /** singing level the detector likes (RMS dBFS), default -20 */
  targetDb?: number;
  /** max boost, default 24 dB */
  maxGainDb?: number;
  /** the detector's RMS gate (dBFS), default -45 */
  gateDb?: number;
  /** keep the boosted noise floor this far below the gate, default 6 dB */
  noiseMarginDb?: number;
  /** gain slew up / down in dB per second */
  riseDbPerSec?: number;
  fallDbPerSec?: number;
}

export class AutoGain {
  readonly targetDb: number;
  readonly maxGainDb: number;
  readonly gateDb: number;
  readonly noiseMarginDb: number;
  readonly rise: number;
  readonly fall: number;
  /** current gain, dB (>= 0) */
  gainDb = 0;
  /** noise floor estimate, dBFS */
  noiseDb = NaN;
  /** singing level estimate (RMS dBFS of active hops), NaN until someone sang */
  speechDb = NaN;
  enabled = true;
  private buckets: number[] = [];
  private bucketMin = Infinity;
  private bucketT = 0;

  constructor(o: AutoGainOptions = {}) {
    this.targetDb = o.targetDb ?? -20;
    this.maxGainDb = o.maxGainDb ?? 24;
    this.gateDb = o.gateDb ?? -45;
    this.noiseMarginDb = o.noiseMarginDb ?? 6;
    this.rise = o.riseDbPerSec ?? 10;
    this.fall = o.fallDbPerSec ?? 30;
  }

  get linear(): number {
    return this.enabled ? Math.pow(10, this.gainDb / 20) : 1;
  }

  reset() {
    this.gainDb = 0;
    this.noiseDb = NaN;
    this.speechDb = NaN;
    this.buckets = [];
    this.bucketMin = Infinity;
    this.bucketT = 0;
  }

  /** feed the RMS (dBFS, pre-gain) of one hop lasting `dt` seconds; returns the gain to apply (dB) */
  update(rmsDb: number, dt: number): number {
    const x = Number.isFinite(rmsDb) ? Math.max(-120, rmsDb) : -120;
    // noise floor: minimum statistics (lowest hop over the last ~8 s, in 1 s buckets): breaths and
    // gaps between phrases reveal the floor, held notes do not raise it
    this.bucketMin = Math.min(this.bucketMin, x);
    this.bucketT += dt;
    if (this.bucketT >= 1) {
      this.buckets.push(this.bucketMin);
      if (this.buckets.length > 8) this.buckets.shift();
      this.bucketMin = Infinity;
      this.bucketT = 0;
    }
    this.noiseDb = Math.min(this.bucketMin, ...this.buckets);
    // singing level: hops clearly above the floor
    const active = x > this.noiseDb + 10 && x > -85;
    if (active) {
      if (Number.isNaN(this.speechDb)) this.speechDb = x;
      else {
        const tau = x > this.speechDb ? 0.5 : 4;
        this.speechDb += (x - this.speechDb) * (1 - Math.exp(-dt / tau));
      }
    }
    if (!this.enabled) return (this.gainDb = 0);
    let want = Number.isNaN(this.speechDb) ? 0 : this.targetDb - this.speechDb;
    // never lift the noise floor past the detector gate
    const noiseCap = this.gateDb - this.noiseMarginDb - this.noiseDb;
    want = Math.max(0, Math.min(this.maxGainDb, want, noiseCap));
    const d = want - this.gainDb;
    this.gainDb += d > 0 ? Math.min(d, this.rise * dt) : Math.max(d, -this.fall * dt);
    return this.gainDb;
  }
}

/** RMS (dBFS) and absolute peak of a block */
export function blockLevels(buf: ArrayLike<number>): { rmsDb: number; peak: number; clipped: number } {
  let s = 0;
  let pk = 0;
  let clipped = 0;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]);
    s += a * a;
    if (a > pk) pk = a;
    if (a >= CLIP_LEVEL) clipped++;
  }
  const rms = Math.sqrt(s / Math.max(1, buf.length));
  return { rmsDb: rms > 0 ? 20 * Math.log10(rms) : -Infinity, peak: pk, clipped };
}

/** a sample at or above this (about -0.1 dBFS) counts as clipped */
export const CLIP_LEVEL = 0.989;

export class LevelMeter {
  rmsDb = -Infinity;
  peakDb = -Infinity;
  private clipUntil = -Infinity;
  /** clipped samples needed in one block to flag clipping (1 lone full-scale sample can be a click) */
  constructor(private minClipped = 3, private holdMs = 2000) {}

  push(block: { rmsDb: number; peak: number; clipped: number }, nowMs: number, dtSec: number): void {
    const pDb = block.peak > 0 ? 20 * Math.log10(block.peak) : -Infinity;
    // peak: instant attack, 20 dB/s fall
    this.peakDb = pDb >= this.peakDb ? pDb : Math.max(pDb, this.peakDb - 20 * dtSec);
    // rms: 100 ms smoothing
    const r = Number.isFinite(block.rmsDb) ? block.rmsDb : -120;
    this.rmsDb = Number.isFinite(this.rmsDb) ? this.rmsDb + (r - this.rmsDb) * (1 - Math.exp(-dtSec / 0.1)) : r;
    if (block.clipped >= this.minClipped) this.clipUntil = nowMs + this.holdMs;
  }

  clipping(nowMs: number): boolean {
    return nowMs < this.clipUntil;
  }
}

/** meter position 0..1 for a dBFS value (-60 dB .. 0 dB) */
export function meterPos(db: number): number {
  if (!Number.isFinite(db)) return 0;
  return Math.max(0, Math.min(1, (db + 60) / 60));
}
