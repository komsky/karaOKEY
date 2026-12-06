/**
 * Performance recording: raw mic audio (pre-gain, mono) placed on the SONG timeline with the same
 * latency compensation as pitch frames, plus the pure helpers replay / mixdown need.
 * Everything here except `TakeBuffer`'s typed arrays is plain math (unit tested in recorder.test.ts).
 */
import type { PitchFrame, VoiceTake } from "./types";

/**
 * Song time (seconds) of an event that happened at AudioContext time `ctxTime`.
 * `songNow` is the heard song time right now (Player.now(): output latency already subtracted), so the
 * song time being *played* right now is `songNow + outLatSec`; mic latency is the full round trip
 * measured by calibration (scheduled output -> captured input). Same formula the pitch frames use.
 */
export function ctxToSongTime(ctxTime: number, ctxNow: number, songNow: number, outLatSec: number, micLatencyMs: number): number {
  return songNow + outLatSec - (ctxNow - ctxTime) - micLatencyMs / 1000;
}

/** 10 s blocks: a 5-minute take touches 30 blocks = 28.8 MB of Int16 at 48 kHz (only blocks written are allocated). */
const BLOCK_SEC = 10;
/** chunks that land within this of where the previous one ended are glued on (clock jitter, not a seek) */
const SNAP_SEC = 0.03;

const f2i = (v: number) => (v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32767));

/**
 * Song-timeline sample store for one mic. Chunks arrive with the song time of their first sample;
 * small jitter is snapped so consecutive chunks stay contiguous, real jumps (seek / restart) land
 * where they belong and overwrite. Memory is bounded by `maxSec` (samples past it are dropped).
 */
export class TakeBuffer {
  private blocks = new Map<number, Int16Array>();
  private next = -1;
  private lo = Infinity;
  private hi = -Infinity;
  readonly blockLen: number;
  readonly maxIdx: number;

  constructor(
    readonly sampleRate: number,
    maxSec = 15 * 60,
  ) {
    this.blockLen = Math.round(sampleRate * BLOCK_SEC);
    this.maxIdx = Math.round(maxSec * sampleRate);
  }

  /** where a chunk starting at song time `t` goes (sample index on the song timeline) */
  placeIndex(t: number): number {
    const idx = Math.round(t * this.sampleRate);
    if (this.next >= 0 && Math.abs(idx - this.next) <= SNAP_SEC * this.sampleRate) return this.next;
    return idx;
  }

  write(t: number, samples: Float32Array) {
    let idx = this.placeIndex(t);
    this.next = idx + samples.length;
    let s = 0;
    if (idx < 0) {
      s = -idx;
      idx = 0;
    }
    const end = Math.min(idx + samples.length - s, this.maxIdx);
    if (end <= idx) return;
    for (let i = idx; i < end; ) {
      const b = Math.floor(i / this.blockLen);
      let blk = this.blocks.get(b);
      if (!blk) this.blocks.set(b, (blk = new Int16Array(this.blockLen)));
      const o = i - b * this.blockLen;
      const n = Math.min(this.blockLen - o, end - i);
      for (let k = 0; k < n; k++) blk[o + k] = f2i(samples[s + k]);
      i += n;
      s += n;
    }
    if (idx < this.lo) this.lo = idx;
    if (end > this.hi) this.hi = end;
  }

  /** forget the continuity anchor (call when recording pauses, so the next chunk is placed by its own time) */
  breakChain() {
    this.next = -1;
  }

  get bytes(): number {
    return this.blocks.size * this.blockLen * 2;
  }

  get seconds(): number {
    return this.hi > this.lo ? (this.hi - this.lo) / this.sampleRate : 0;
  }

  reset() {
    this.blocks.clear();
    this.next = -1;
    this.lo = Infinity;
    this.hi = -Infinity;
  }

  /** contiguous copy of everything written (gaps are silence), or null when empty */
  take(): VoiceTake | null {
    if (!(this.hi > this.lo)) return null;
    const out = new Int16Array(this.hi - this.lo);
    for (const [b, blk] of this.blocks) {
      const start = b * this.blockLen;
      const a = Math.max(start, this.lo);
      const e = Math.min(start + this.blockLen, this.hi);
      if (e > a) out.set(blk.subarray(a - start, e - start), a - this.lo);
    }
    return { sampleRate: this.sampleRate, t0: this.lo / this.sampleRate, samples: out };
  }
}

/**
 * When/where to start a source whose sample 0 sits at song time `at`, for playback starting at song
 * time `from`: `when` = seconds after the backing starts, `offset` = seconds into the source.
 */
export function overlayStart(at: number, from: number): { when: number; offset: number } {
  return at >= from ? { when: at - from, offset: 0 } : { when: 0, offset: from - at };
}

/** Int16 take samples -> Float32 (optionally a song-time window [from, to)) */
export function takeToFloat(take: VoiceTake, from = -Infinity, to = Infinity): { t0: number; data: Float32Array<ArrayBuffer> } {
  const sr = take.sampleRate;
  const a = Math.max(0, Math.floor((from - take.t0) * sr));
  const b = Math.min(take.samples.length, Math.ceil((to - take.t0) * sr));
  const n = Math.max(0, b - a);
  const data = new Float32Array(n);
  for (let i = 0; i < n; i++) data[i] = take.samples[a + i] / 32768;
  return { t0: take.t0 + a / sr, data };
}

/** peak of an Int16 take, 0..1 */
export function takePeak(take: VoiceTake): number {
  let m = 0;
  const s = take.samples;
  for (let i = 0; i < s.length; i++) {
    const v = s[i] < 0 ? -s[i] : s[i];
    if (v > m) m = v;
  }
  return m / 32768;
}

/**
 * Gain that brings a voice with `peak` to about `target` (default -4 dBFS) without pumping up
 * silence: never more than `maxGain` (24 dB).
 */
export function voiceGain(peak: number, target = 0.63, maxGain = 16): number {
  if (!(peak > 1e-4)) return 1;
  return Math.min(target / peak, maxGain);
}

/** Mix levels so the sum of backing + voices stays under full scale (simple headroom split). */
export function mixLevels(nVoices: number, backing = 0.8): { backing: number; voice: number } {
  if (nVoices <= 0) return { backing: Math.min(1, backing), voice: 0 };
  return { backing: backing * 0.72, voice: 0.9 / Math.sqrt(nVoices) };
}

/** Song-time window of the best line: [from, to) about `windowSec` long, centred on it. */
export function bestMomentWindow(
  lines: { lineIndex: number; perfection: number; score?: number; trackIndex?: number }[],
  lineTimes: (lineIndex: number, trackIndex: number) => { start: number; end: number } | undefined,
  duration: number,
  windowSec = 15,
): { from: number; to: number; lineIndex: number; trackIndex: number } | null {
  let best: (typeof lines)[number] | null = null;
  let bestKey = -Infinity;
  for (const l of lines) {
    if (!lineTimes(l.lineIndex, l.trackIndex ?? 0)) continue;
    // perfection first, points on that line as tie-break (longer, harder lines win ties)
    const key = l.perfection * 1e6 + (l.score ?? 0);
    if (key > bestKey) (bestKey = key), (best = l);
  }
  if (!best) return null;
  const ti = best.trackIndex ?? 0;
  const t = lineTimes(best.lineIndex, ti)!;
  const len = Math.max(0, t.end - t.start);
  const win = Math.max(windowSec, Math.min(len + 2, windowSec * 2));
  let from = t.start - (win - len) / 2;
  const dur = duration > 0 ? duration : t.end + win;
  if (from + win > dur) from = dur - win;
  if (from < 0) from = 0;
  return { from, to: Math.min(dur, from + win), lineIndex: best.lineIndex, trackIndex: ti };
}

/**
 * A hummed stand-in voice from pitch frames (demo singers have no audio): a soft sine glide
 * following the detected pitch, faded in/out at voicing edges. Same song-time alignment as frames.
 */
export function synthTake(frames: PitchFrame[], sampleRate = 48000, gain = 0.25): VoiceTake | null {
  const fs = frames.filter((f) => Number.isFinite(f.t)).sort((a, b) => a.t - b.t);
  if (!fs.length) return null;
  const t0 = Math.max(0, fs[0].t);
  const t1 = fs[fs.length - 1].t + 0.05;
  const n = Math.max(0, Math.ceil((t1 - t0) * sampleRate));
  if (!n) return null;
  const out = new Int16Array(n);
  let phase = 0;
  let amp = 0;
  let hz = 220;
  let k = 0;
  for (let i = 0; i < n; i++) {
    const t = t0 + i / sampleRate;
    while (k + 1 < fs.length && fs[k + 1].t <= t) k++;
    const f = fs[k];
    const voiced = f.hz > 0 && Number.isFinite(f.midi) && t - f.t < 0.06;
    if (voiced) hz += (f.hz - hz) * 0.002;
    const target = voiced ? gain : 0;
    amp += (target - amp) * 0.0015;
    phase += (2 * Math.PI * hz) / sampleRate;
    if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
    // fundamental + a little 2nd/3rd harmonic so it reads as a voice-ish hum, not a test tone
    const v = amp * (Math.sin(phase) + 0.3 * Math.sin(2 * phase) + 0.12 * Math.sin(3 * phase)) * 0.7;
    out[i] = f2i(v);
  }
  return { sampleRate, t0, samples: out };
}

/** Minimal 16-bit PCM WAV encoder (interleaves the given channels). */
export function encodeWav(channels: Float32Array[], sampleRate: number): ArrayBuffer {
  const nc = Math.max(1, channels.length);
  const n = channels[0]?.length ?? 0;
  const data = n * nc * 2;
  const buf = new ArrayBuffer(44 + data);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + data, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, nc, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * nc * 2, true);
  v.setUint16(32, nc * 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, data, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nc; c++) {
      v.setInt16(o, f2i(channels[c]?.[i] ?? 0), true);
      o += 2;
    }
  }
  return buf;
}
