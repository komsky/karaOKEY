/**
 * Log-frequency spectrogram (pure; runs inside spectro.worker.ts) + in-browser f0 for "snap to melody".
 * The spectrogram grid is aligned with the piano roll: rows are MIDI pitches (ROWS_PER_SEMI per semitone,
 * row 0 = SPEC_HI), columns are frames every `hop` seconds with the analysis window centred on the frame time.
 */
import { PitchDetector } from "pitchy";
import type { F0Curve } from "./model";

export const SPEC_LO = 28; // E1
export const SPEC_HI = 100; // E7
export const ROWS_PER_SEMI = 3;
export const SPEC_ROWS = (SPEC_HI - SPEC_LO) * ROWS_PER_SEMI + 1;

export interface Spectrogram {
  /** seconds per column */
  hop: number;
  cols: number;
  rows: number;
  /** row-major, rows x cols, 0..255 (dB mapped, 255 = loudest in the song) */
  data: Uint8Array;
}

/** In-place iterative radix-2 complex FFT (n = power of two). */
export function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/** Halve the sample rate (2-tap average + pick) until it is at most maxRate. */
export function decimate(samples: Float32Array, sampleRate: number, maxRate = 24000): { samples: Float32Array; sampleRate: number } {
  let s = samples;
  let sr = sampleRate;
  while (sr > maxRate) {
    const out = new Float32Array(s.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = 0.25 * (s[2 * i - 1] ?? 0) + 0.5 * s[2 * i] + 0.25 * (s[2 * i + 1] ?? 0);
    s = out;
    sr /= 2;
  }
  return { samples: s, sampleRate: sr };
}

/** Frequency of a spectrogram row (Hz). */
export function rowHz(row: number): number {
  const midi = SPEC_HI - row / ROWS_PER_SEMI;
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * STFT magnitude (Hann, n = 2048 at <= 24 kHz) resampled onto the MIDI grid, in dB, mapped to 0..255
 * over a 70 dB range below the loudest bin. `onChunk` receives finished column ranges for progressive display.
 */
export function computeSpectrogram(
  samples0: Float32Array,
  sampleRate0: number,
  hop = 0.01,
  onChunk?: (fromCol: number, toCol: number) => void,
): Spectrogram {
  const { samples, sampleRate: sr } = decimate(samples0, sampleRate0);
  const N = 2048;
  const cols = Math.max(1, Math.ceil(samples.length / sr / hop));
  const rows = SPEC_ROWS;
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  // per row: fractional FFT bin of its centre and the bin range it covers (+-half a row)
  const k0 = new Int32Array(rows);
  const k1 = new Int32Array(rows);
  const kc = new Float32Array(rows);
  for (let r = 0; r < rows; r++) {
    const f = rowHz(r);
    const lo = rowHz(r + 0.5);
    const hi = rowHz(r - 0.5);
    kc[r] = (f * N) / sr;
    k0[r] = Math.max(1, Math.floor((lo * N) / sr));
    k1[r] = Math.min(N / 2 - 1, Math.ceil((hi * N) / sr));
  }
  const db = new Float32Array(rows * cols);
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  const mag = new Float32Array(N / 2);
  const hopS = hop * sr;
  let gmax = -Infinity;
  for (let c = 0; c < cols; c++) {
    const centre = Math.round(c * hopS);
    const s0 = centre - N / 2;
    for (let i = 0; i < N; i++) {
      const j = s0 + i;
      re[i] = j >= 0 && j < samples.length ? samples[j] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k < N / 2; k++) mag[k] = re[k] * re[k] + im[k] * im[k];
    for (let r = 0; r < rows; r++) {
      let m: number;
      if (k1[r] - k0[r] <= 1) {
        // narrow rows (low pitches): linear interpolation between bins
        const k = kc[r];
        const a = Math.floor(k);
        const t = k - a;
        m = (mag[a] ?? 0) * (1 - t) + (mag[a + 1] ?? 0) * t;
      } else {
        m = 0;
        for (let k = k0[r]; k <= k1[r]; k++) if (mag[k] > m) m = mag[k];
      }
      const v = 10 * Math.log10(m + 1e-12);
      db[r * cols + c] = v;
      if (v > gmax) gmax = v;
    }
    if (onChunk && (c + 1) % 500 === 0) onChunk(c - 499, c + 1);
  }
  const data = new Uint8Array(rows * cols);
  const range = 70;
  for (let i = 0; i < data.length; i++) {
    const x = (db[i] - (gmax - range)) / range;
    data[i] = x <= 0 ? 0 : x >= 1 ? 255 : Math.round(x * 255);
  }
  return { hop, cols, rows, data };
}

/** 256-entry RGBA colour map (deep violet -> magenta -> gold), alpha rising with level. */
export function spectroPalette(): Uint8ClampedArray {
  const stops: [number, [number, number, number, number]][] = [
    [0, [14, 11, 31, 0]],
    [0.35, [60, 20, 110, 120]],
    [0.6, [190, 40, 140, 200]],
    [0.8, [255, 90, 110, 235]],
    [1, [255, 214, 120, 255]],
  ];
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    let s = 0;
    while (s < stops.length - 2 && x > stops[s + 1][0]) s++;
    const [xa, ca] = stops[s];
    const [xb, cb] = stops[s + 1];
    const t = (x - xa) / (xb - xa);
    for (let ch = 0; ch < 4; ch++) lut[i * 4 + ch] = ca[ch] + (cb[ch] - ca[ch]) * t;
  }
  return lut;
}

/**
 * f0 of `samples` over the given spans (pitchy McLeod), as a curve indexed from 0 s
 * (NaN outside the spans or where unvoiced) that pitchFromF0 can read.
 */
export function f0ForSpans(
  samples: Float32Array,
  sampleRate: number,
  spans: { start: number; end: number }[],
  hop = 0.01,
): F0Curve {
  const N = 2048;
  const end = Math.max(0, ...spans.map((s) => s.end));
  const midi = new Float32Array(Math.ceil(end / hop) + 1).fill(NaN);
  const det = PitchDetector.forFloat32Array(N);
  det.minVolumeDecibels = -45;
  const buf = new Float32Array(N);
  for (const sp of spans) {
    for (let i = Math.max(0, Math.floor(sp.start / hop)); i * hop <= sp.end && i < midi.length; i++) {
      const c = Math.round(i * hop * sampleRate) - N / 2;
      for (let k = 0; k < N; k++) buf[k] = samples[c + k] ?? 0;
      const [hz, clarity] = det.findPitch(buf, sampleRate);
      if (clarity > 0.8 && hz > 60 && hz < 1400) midi[i] = 69 + 12 * Math.log2(hz / 440);
    }
  }
  return { hop, midi };
}
