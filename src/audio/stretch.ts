/**
 * Pitch-preserving time stretch (WSOLA, waveform-similarity overlap-add). Our own implementation,
 * no external DSP libraries. Pure functions: runs in node (tests), the main thread or a Worker.
 *
 * Algorithm: output frames of N samples (Hann window, 50% overlap, so the windows sum to 1) are
 * written every Hs = N/2 output samples. Output frame k nominally reads input at k * Ha with
 * Ha = Hs * rate. Around that nominal position we search +-tol samples for the input segment
 * that best continues the previous frame (normalized cross-correlation against the "natural
 * continuation" input[prev + Hs ...]). Because only whole waveform segments are copied, the
 * pitch is preserved; because the offset is bounded by tol (~11 ms), output sample n always maps
 * to input sample n * rate within +-tol, so song time stays linear (A/V sync).
 *
 * Speed: the search runs on a 4x decimated mono mix (coarse) and is refined at full rate over
 * +-4 samples on a 2x strided correlation, so a 4-minute stereo song stretches in a few seconds.
 */

export interface StretchOptions {
  /** frame length in seconds (default 0.046) */
  frameSec?: number;
  /** search tolerance in seconds (default 0.011) */
  tolSec?: number;
  /** progress callback 0..1 (called ~50 times) */
  onProgress?: (p: number) => void;
}

const DEC = 4;

/** Downmix to mono and decimate by DEC with a box filter (cheap low-pass for the coarse search). */
function decimatedMono(chs: Float32Array[]): Float32Array {
  const n = chs[0].length;
  const m = Math.floor(n / DEC);
  const out = new Float32Array(m);
  const nc = chs.length;
  const k = 1 / (DEC * nc);
  for (let c = 0; c < nc; c++) {
    const x = chs[c];
    for (let i = 0, j = 0; i < m; i++, j += DEC) out[i] += (x[j] + x[j + 1] + x[j + 2] + x[j + 3]) * k;
  }
  return out;
}

function fullMono(chs: Float32Array[]): Float32Array {
  if (chs.length === 1) return chs[0];
  const n = chs[0].length;
  const out = new Float32Array(n);
  const k = 1 / chs.length;
  for (const x of chs) for (let i = 0; i < n; i++) out[i] += x[i] * k;
  return out;
}

/**
 * Time-stretch `channels` (equal length) by `rate` (0.25..1 slows down; output length ~ len / rate)
 * without changing pitch. Returns new channel arrays.
 */
export function wsolaStretch(channels: Float32Array[], sampleRate: number, rate: number, opts: StretchOptions = {}): Float32Array[] {
  if (!channels.length) return [];
  const len = channels[0].length;
  if (!(rate > 0) || Math.abs(rate - 1) < 1e-6 || len === 0) return channels.map((c) => c.slice());
  // N: even multiple of 2 * DEC so Hs and the decimated sizes stay integral
  const step = 2 * DEC;
  const N = Math.max(step * 8, Math.round(((opts.frameSec ?? 0.046) * sampleRate) / step) * step);
  const Hs = N / 2;
  const Ha = Hs * rate;
  const tol = Math.max(DEC * 2, Math.round(((opts.tolSec ?? 0.011) * sampleRate) / DEC) * DEC);
  const outLen = Math.round(len / rate);
  const nc = channels.length;
  const out = channels.map(() => new Float32Array(outLen + N));

  // periodic Hann: w[i] + w[i + N/2] = 1
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);

  const mono = fullMono(channels);
  const dmono = decimatedMono(channels);
  const dLen = dmono.length;
  // coarse comparison: the overlap region (first Hs samples of the frame), decimated
  const cmpD = Hs / DEC;
  const tolD = tol / DEC;
  // prefix sum of squares on the decimated signal: candidate energies in O(1)
  const pre = new Float64Array(dLen + 1);
  for (let i = 0; i < dLen; i++) pre[i + 1] = pre[i] + dmono[i] * dmono[i];

  const maxPos = Math.max(0, len - N);
  const frames = Math.ceil(outLen / Hs) + 1;
  let prev = 0; // input position of the previous frame
  let lastReport = -1;

  for (let k = 0; k < frames; k++) {
    const nominal = Math.round(k * Ha);
    let pos: number;
    if (k === 0) pos = 0;
    else {
      const target = prev + Hs; // natural continuation of the previous frame
      const lo = Math.max(0, nominal - tol);
      const hi = Math.min(maxPos, nominal + tol);
      if (hi <= lo || target + N > len) pos = Math.min(Math.max(nominal, 0), maxPos);
      else {
        // coarse search on the decimated signal
        const tD = Math.floor(target / DEC);
        const loD = Math.floor(lo / DEC);
        const hiD = Math.min(Math.floor(hi / DEC), dLen - cmpD - 1);
        let best = loD;
        let bestScore = -Infinity;
        if (tD + cmpD <= dLen && hiD >= loD) {
          for (let c = loD; c <= hiD; c++) {
            let s = 0;
            for (let i = 0; i < cmpD; i++) s += dmono[tD + i] * dmono[c + i];
            const e = pre[c + cmpD] - pre[c];
            const score = s / Math.sqrt(e + 1e-9);
            // tiny bias toward the nominal position keeps the time map tight on ties (silence)
            const bias = -1e-6 * Math.abs(c - nominal / DEC);
            if (score + bias > bestScore) {
              bestScore = score + bias;
              best = c;
            }
          }
        } else best = Math.round(nominal / DEC);
        // fine search at full rate around the coarse winner (stride-2 correlation)
        const center = best * DEC;
        let fBest = center;
        let fScore = -Infinity;
        const fLo = Math.max(lo, center - DEC);
        const fHi = Math.min(hi, center + DEC);
        for (let c = fLo; c <= fHi; c++) {
          let s = 0;
          let e = 0;
          for (let i = 0; i < Hs; i += 2) {
            const v = mono[c + i];
            s += mono[target + i] * v;
            e += v * v;
          }
          const score = s / Math.sqrt(e + 1e-9);
          if (score > fScore) {
            fScore = score;
            fBest = c;
          }
        }
        pos = Math.min(Math.max(fBest, 0), maxPos);
      }
    }
    prev = pos;
    // overlap-add the windowed frame
    const o = k * Hs;
    const n = Math.min(N, len - pos, out[0].length - o);
    for (let c = 0; c < nc; c++) {
      const x = channels[c];
      const y = out[c];
      for (let i = 0; i < n; i++) y[o + i] += x[pos + i] * win[i];
    }
    if (opts.onProgress) {
      const p = Math.floor((k / frames) * 50);
      if (p !== lastReport) {
        lastReport = p;
        opts.onProgress(p / 50);
      }
    }
  }
  // the first half-frame only got the rising half of a window: copy the input there instead
  for (let c = 0; c < nc; c++) {
    const x = channels[c];
    const y = out[c];
    for (let i = 0; i < Hs && i < outLen; i++) y[i] = x[i];
  }
  opts.onProgress?.(1);
  return out.map((y) => y.subarray(0, outLen).slice());
}
