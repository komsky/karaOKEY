/**
 * Waveform peaks + onset envelope for the editor (pure, computed once per song).
 */

export interface Peaks {
  /** seconds per bin */
  hop: number;
  /** max |sample| per bin, 0..1 */
  peak: Float32Array;
  /** RMS per bin, 0..1 */
  rms: Float32Array;
  duration: number;
}

/** Downmix channels to mono. */
export function mixDown(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const n = channels[0].length;
  const out = new Float32Array(n);
  for (const ch of channels) for (let i = 0; i < n; i++) out[i] += ch[i] / channels.length;
  return out;
}

export function computePeaks(samples: Float32Array, sampleRate: number, hop = 0.01): Peaks {
  const win = Math.max(1, Math.round(sampleRate * hop));
  const bins = Math.ceil(samples.length / win);
  const peak = new Float32Array(bins);
  const rms = new Float32Array(bins);
  for (let b = 0; b < bins; b++) {
    let mx = 0;
    let sq = 0;
    const s0 = b * win;
    const s1 = Math.min(samples.length, s0 + win);
    for (let i = s0; i < s1; i++) {
      const v = samples[i];
      const a = v < 0 ? -v : v;
      if (a > mx) mx = a;
      sq += v * v;
    }
    peak[b] = mx;
    rms[b] = Math.sqrt(sq / Math.max(1, s1 - s0));
  }
  // normalise so quiet stems are still visible
  let gmax = 0;
  for (let b = 0; b < bins; b++) gmax = Math.max(gmax, peak[b]);
  if (gmax > 0 && gmax < 1) {
    const g = 1 / gmax;
    for (let b = 0; b < bins; b++) {
      peak[b] = Math.min(1, peak[b] * g);
      rms[b] = Math.min(1, rms[b] * g);
    }
  }
  return { hop, peak, rms, duration: samples.length / sampleRate };
}

/**
 * Onset envelope = positive half-wave rectified derivative of log energy;
 * onsets = local maxima above an adaptive (moving median + delta) threshold, min gap 60 ms.
 * Returns onset times in seconds, ascending.
 */
export function computeOnsets(rms: Float32Array, hop: number): number[] {
  const n = rms.length;
  if (n < 3) return [];
  const env = new Float32Array(n);
  let prev = Math.log10(1e-4 + rms[0] * rms[0]);
  for (let i = 1; i < n; i++) {
    const cur = Math.log10(1e-4 + rms[i] * rms[i]);
    env[i] = Math.max(0, cur - prev);
    prev = cur;
  }
  // light smoothing
  const sm = new Float32Array(n);
  for (let i = 1; i < n - 1; i++) sm[i] = (env[i - 1] + 2 * env[i] + env[i + 1]) / 4;
  const half = Math.max(2, Math.round(0.25 / hop));
  const minGap = Math.round(0.06 / hop);
  const out: number[] = [];
  let last = -Infinity;
  for (let i = 1; i < n - 1; i++) {
    const v = sm[i];
    if (v <= sm[i - 1] || v < sm[i + 1]) continue;
    // adaptive threshold: mean of the neighbourhood + delta
    let sum = 0;
    let c = 0;
    for (let k = Math.max(0, i - half); k < Math.min(n, i + half); k++) {
      sum += sm[k];
      c++;
    }
    const thr = (sum / c) * 1.5 + 0.08;
    if (v < thr) continue;
    if (i - last < minGap) continue;
    out.push(i * hop);
    last = i;
  }
  return out;
}

/** Nearest value in a sorted array within tol of t, else null. */
export function snapTo(t: number, sorted: number[], tol: number): number | null {
  if (!sorted.length) return null;
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  let best: number | null = null;
  for (const k of [lo - 1, lo]) {
    if (k < 0 || k >= sorted.length) continue;
    const d = Math.abs(sorted[k] - t);
    if (d <= tol && (best === null || d < Math.abs(best - t))) best = sorted[k];
  }
  return best;
}
